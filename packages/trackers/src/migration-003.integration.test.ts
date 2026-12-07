/**
 * Migration 003 and the new PgTrackerStore methods against a real, throwaway
 * Postgres. Self-skips unless TRACKERS_TEST_DATABASE_URL is set. The `trackers`
 * schema is dropped and rebuilt, so never point this at anything but a scratch
 * instance. Setup as in migrations.integration.test.ts.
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

const DB_URL = process.env.TRACKERS_TEST_DATABASE_URL;
const maybeDescribe = DB_URL ? describe : describe.skip;
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const BULK_FIXES = 10_000;
const at = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour));

maybeDescribe('migration 003 on a database that already holds fixes', () => {
  let sql: postgres.Sql;
  let before003: string;
  let phone: string;
  let tablet: string;
  let bag: string;
  let migrationMs = 0;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');

    before003 = await mkdtemp(join(tmpdir(), 'trackers-mig3-'));
    for (const f of ['001-trackers.sql', '002-trackers-stored-fields.sql']) {
      await copyFile(join(MIGRATIONS, f), join(before003, f));
    }
    await runMigrations(sql, { migrationsDir: before003, schema: 'trackers' });

    const ids = await sql<{ id: string }[]>`
      INSERT INTO trackers.trackers (provider, provider_tracker_id, name, kind)
      VALUES ('tile', 'fake-phone', 'EXAMPLE phone', 'PHONE'),
             ('tile', 'fake-tablet', 'EXAMPLE tablet', 'PHONE'),
             ('tile', 'fake-bag', 'EXAMPLE bag', 'TILE')
      RETURNING id
    `;
    [phone, tablet, bag] = ids.map((r) => r.id) as [string, string, string];
    const insert = (trackerId: string, hour: number, reportedBy: string | null) => sql`
      INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, reported_by)
      VALUES (${trackerId}, ${at(hour)}, 0, 0, ${reportedBy})
    `;
    await insert(phone, 2, 'fake-reporter-phone');
    await insert(phone, 1, 'fake-reporter-phone');
    await insert(phone, 3, null);
    await insert(tablet, 4, 'fake-reporter-tablet');
    // A tag's fixes: by the phone, by a stranger. Neither teaches anything.
    await insert(bag, 1, 'fake-reporter-phone');
    await insert(bag, 2, 'fake-reporter-stranger');
    await sql`
      INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, reported_by)
      SELECT ${bag}, TIMESTAMPTZ '2025-01-01' + make_interval(mins => g), 0, 0, 'fake-reporter-stranger'
        FROM generate_series(1, ${BULK_FIXES}) AS g
    `;

    await copyFile(join(MIGRATIONS, '003-trackers-own-reporters.sql'), join(before003, '003-trackers-own-reporters.sql'));
    const started = performance.now();
    expect(await runMigrations(sql, { migrationsDir: before003, schema: 'trackers' })).toEqual([
      '003-trackers-own-reporters.sql',
    ]);
    migrationMs = performance.now() - started;
    // The store is written against the latest schema.
    await runMigrations(sql, { migrationsDir: MIGRATIONS, schema: 'trackers' });
  }, 120_000);

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await sql?.end();
    if (before003) await rm(before003, { recursive: true, force: true });
  });

  it('marks the PHONE trackers as reporting devices', async () => {
    const rows = await sql<{ id: string; is_reporter: boolean }[]>`SELECT id, is_reporter FROM trackers.trackers`;
    const byId = new Map(rows.map((r) => [r.id, r.is_reporter]));
    expect(byId.get(phone)).toBe(true);
    expect(byId.get(tablet)).toBe(true);
    expect(byId.get(bag)).toBe(false);
  });

  it('fills own_reporters from the reporting devices\' own fixes, earliest sighting first', async () => {
    const rows = await sql<{ reporter_id: string; tracker_id: string; first_seen_at: Date }[]>`
      SELECT reporter_id, tracker_id, first_seen_at FROM trackers.own_reporters ORDER BY reporter_id
    `;
    expect([...rows]).toEqual([
      { reporter_id: 'fake-reporter-phone', tracker_id: phone, first_seen_at: at(1) },
      { reporter_id: 'fake-reporter-tablet', tracker_id: tablet, first_seen_at: at(4) },
    ]);
  });

  it('accepts the new rule names and keeps rejecting unknown ones', async () => {
    for (const rule of ['stranger-ping', 'missing']) {
      await sql`INSERT INTO trackers.conditions (tracker_id, rule, priority, opened_at) VALUES (${bag}, ${rule}, 'interrupt', NOW())`;
    }
    let rejected = false;
    try {
      await sql`INSERT INTO trackers.conditions (tracker_id, rule, priority, opened_at) VALUES (${bag}, 'nonsense', 'notice', NOW())`;
    } catch (err) {
      rejected = /conditions_rule_check/.test((err as Error).message);
    }
    expect(rejected).toBe(true);
  });

  it(`runs over ${BULK_FIXES} fixes well inside the 10 second plugin-startup limit`, () => {
    // eslint-disable-next-line no-console
    console.log(`migration 003 over ${BULK_FIXES + 6} fixes: ${Math.round(migrationMs)} ms`);
    expect(migrationMs).toBeLessThan(5_000);
  });

  it('PgTrackerStore reads and writes the new columns and tables', async () => {
    const store = new PgTrackerStore(sql);
    const t = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true },
      at(10)
    );
    expect(t.is_reporter).toBe(true);
    expect(await store.learnOwnReporter('tile', 'fake-reporter-phone', t.id, at(10))).toBe(false);
    expect(await store.learnOwnReporter('tile', 'fake-reporter-new', t.id, at(10))).toBe(true);
    expect((await store.listOwnReporters()).map((r) => r.reporter_id)).toEqual([
      'fake-reporter-new',
      'fake-reporter-phone',
      'fake-reporter-tablet',
    ]);

    expect((await store.newestFixFrom(bag, ['fake-reporter-phone']))!.fix_at).toEqual(at(1));
    expect(await store.newestFixFrom(bag, [])).toBeNull();
    const own = ['fake-reporter-phone', 'fake-reporter-tablet'];
    expect((await store.newestFixesFrom(phone, own, 5)).map((f) => f.fix_at)).toEqual([at(2), at(1)]);
    expect((await store.newestFixesFrom(phone, own, 1)).map((f) => f.fix_at)).toEqual([at(2)]);
    expect((await store.newestFixesFrom(bag, own, 5)).map((f) => f.fix_at)).toEqual([at(1)]);
    expect(await store.newestFixesFrom(bag, [], 5)).toEqual([]);
    expect((await store.oldestPolledFix(bag))!.fix_at.getUTCFullYear()).toBe(2025);
    const newest = (await store.listFixes(bag, { limit: 1 }))[0]!;
    expect((await store.getFix(newest.id))!.id).toBe(newest.id);

    const c = await store.openCondition({ trackerId: tablet, rule: 'stranger-ping', priority: 'interrupt', openedAt: at(11), openedFixId: null });
    await store.markFixAnnounced(c.id, newest.id);
    expect((await store.getOpenCondition(tablet, 'stranger-ping'))!).toMatchObject({ announced_fix_id: newest.id, announced_at: null });
    await store.markAnnounced(c.id, at(12), null);
    expect((await store.getOpenCondition(tablet, 'stranger-ping'))!).toMatchObject({ announced_fix_id: null, announced_at: at(12) });
  });
});
