/**
 * Migration 004 and the history side of PgTrackerStore against a real,
 * throwaway Postgres. Self-skips unless TRACKERS_TEST_DATABASE_URL is set. The
 * `trackers` schema is dropped and rebuilt, so never point this at anything but
 * a scratch instance. Setup as in migrations.integration.test.ts.
 *
 * Every id, name and value below is invented.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '@jarvus/claude-assist-core';
import { PgTrackerStore } from './store.js';
import type { ProviderFix } from './types.js';

const DB_URL = process.env.TRACKERS_TEST_DATABASE_URL;
const maybeDescribe = DB_URL ? describe : describe.skip;
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const BEFORE = ['001-trackers.sql', '002-trackers-stored-fields.sql', '003-trackers-own-reporters.sql'];
const BULK_FIXES = 10_000;
const at = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour));
const fix = (hour: number, latitude = 0, reportedBy: string | null = null, accuracyMeters: number | null = 20): ProviderFix => ({
  at: at(hour),
  latitude,
  longitude: 0,
  accuracyMeters,
  reportedBy,
  details: reportedBy ? { owned: true } : {},
});

maybeDescribe('migration 004 on a database that already holds fixes', () => {
  let sql: postgres.Sql;
  let before004: string;
  let bag: string;
  let migrationMs = 0;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');

    before004 = await mkdtemp(join(tmpdir(), 'trackers-mig4-'));
    for (const f of BEFORE) await copyFile(join(MIGRATIONS, f), join(before004, f));
    await runMigrations(sql, { migrationsDir: before004, schema: 'trackers' });

    const [row] = await sql<{ id: string }[]>`
      INSERT INTO trackers.trackers (provider, provider_tracker_id, name, kind)
      VALUES ('tile', 'fake-bag', 'EXAMPLE bag', 'TILE') RETURNING id
    `;
    bag = row!.id;
    await sql`
      INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, reported_by)
      SELECT ${bag}, TIMESTAMPTZ '2025-01-01' + make_interval(mins => g), 0, 0, 'fake-reporter-stranger'
        FROM generate_series(1, ${BULK_FIXES}) AS g
    `;

    // Then 004 alone; later migrations have their own tests.
    await copyFile(join(MIGRATIONS, '004-trackers-history.sql'), join(before004, '004-trackers-history.sql'));
    const started = performance.now();
    expect(await runMigrations(sql, { migrationsDir: before004, schema: 'trackers' })).toEqual([
      '004-trackers-history.sql',
    ]);
    migrationMs = performance.now() - started;
  }, 120_000);

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await sql?.end();
    if (before004) await rm(before004, { recursive: true, force: true });
  });

  it('marks every existing fix as from the poll, and leaves every cursor unset', async () => {
    const [counts] = await sql<{ poll: number; other: number }[]>`
      SELECT count(*) FILTER (WHERE source = 'poll')::int AS poll,
             count(*) FILTER (WHERE source <> 'poll')::int AS other
        FROM trackers.fixes
    `;
    expect(counts).toEqual({ poll: BULK_FIXES, other: 0 });
    const [t] = await sql<{ history_synced_through: Date | null }[]>`
      SELECT history_synced_through FROM trackers.trackers WHERE id = ${bag}
    `;
    expect(t!.history_synced_through).toBeNull();
  });

  it('rejects a source that is neither poll nor history', async () => {
    let rejected = false;
    try {
      await sql`INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, source) VALUES (${bag}, NOW(), 0, 0, 'guess')`;
    } catch (err) {
      rejected = /fixes_source_check/.test((err as Error).message);
    }
    expect(rejected).toBe(true);
  });

  it(`runs over ${BULK_FIXES} fixes well inside the 10 second plugin-startup limit`, () => {
    // eslint-disable-next-line no-console
    console.log(`migration 004 over ${BULK_FIXES} fixes: ${Math.round(migrationMs)} ms`);
    expect(migrationMs).toBeLessThan(5_000);
  });

  it('recordHistory: conflict-skip, the newest fix, the cursor, and no reporter', async () => {
    const store = new PgTrackerStore(sql);
    const t = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-keys', name: 'EXAMPLE keys', kind: 'TILE', isReporter: false },
      at(0)
    );
    const polled = (await store.insertFix(t.id, fix(10, 0, 'fake-reporter-stranger'), at(10)))!;
    expect(polled.source).toBe('poll');

    // Unsorted, a repeated time, one the poll already has, all older than the newest.
    const n = await store.recordHistory(
      t.id,
      [fix(8, 0.001, 'ignored'), fix(10, 0.9), fix(7, 0.002, null, null), fix(8, 0.003)],
      at(11),
      at(11)
    );
    expect(n).toBe(2);
    const rows = await store.listFixes(t.id, { limit: 10 });
    expect(rows.map((r) => [r.fix_at, r.source, r.reported_by, r.accuracy_meters, r.details])).toEqual([
      [at(10), 'poll', 'fake-reporter-stranger', 20, { owned: true }],
      [at(8), 'history', null, 20, {}],
      [at(7), 'history', null, null, {}],
    ]);
    let tracker = (await store.getTracker(t.id))!;
    expect(tracker.last_fix_id).toBe(polled.id);
    expect(tracker.last_reported_by).toBe('fake-reporter-stranger');
    expect(tracker.history_synced_through).toEqual(at(11));

    // A newer one becomes the newest; an empty run still moves the cursor.
    expect(await store.recordHistory(t.id, [fix(12, 0.004)], at(13), at(13))).toBe(1);
    tracker = (await store.getTracker(t.id))!;
    expect(tracker.last_fix_at).toEqual(at(12));
    expect(tracker.last_reported_by).toBeNull();
    expect(await store.recordHistory(t.id, [], at(14), at(14))).toBe(0);
    expect((await store.getTracker(t.id))!.history_synced_through).toEqual(at(14));

    // The anchor fallback ignores history fixes.
    expect((await store.oldestPolledFix(t.id))!.id).toBe(polled.id);

    // The poll's report of a fix history stored first replaces it in place.
    const historyRow = rows.find((r) => r.source === 'history' && r.fix_at.getTime() === at(8).getTime())!;
    const replaced = await store.insertFix(t.id, fix(8, 0.003, 'fake-reporter-other'), at(15));
    expect(replaced).toMatchObject({ id: historyRow.id, source: 'poll', reported_by: 'fake-reporter-other', details: { owned: true } });
    // ...but never a poll row.
    expect(await store.insertFix(t.id, fix(8, 0.5, 'fake-reporter-third'), at(16))).toBeNull();
    // The poll upgrading the newest fix refreshes the denormalized reporter.
    const newest = await store.insertFix(t.id, fix(12, 0.004, 'fake-reporter-other'), at(17));
    expect(newest!.id).toBe(tracker.last_fix_id!);
    expect((await store.getTracker(t.id))!.last_reported_by).toBe('fake-reporter-other');
  });

  it('recordHistory stores a large backfill in one call', async () => {
    const store = new PgTrackerStore(sql);
    const t = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-bike', name: 'EXAMPLE bike', kind: 'TILE', isReporter: false },
      at(0)
    );
    const many = Array.from({ length: 2500 }, (_, i) => ({ ...fix(0), at: new Date(at(0).getTime() + i * 60_000) }));
    expect(await store.recordHistory(t.id, many, at(100), at(100))).toBe(2500);
    expect((await store.getTracker(t.id))!.last_fix_at).toEqual(many.at(-1)!.at);
  });
});
