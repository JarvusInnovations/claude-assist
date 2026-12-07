/**
 * Migration 002 and PgTrackerStore against a real, throwaway Postgres.
 * Self-skips unless TRACKERS_TEST_DATABASE_URL is set. The database is used
 * whole: the `trackers` schema is dropped and rebuilt, so never point this at
 * anything but a scratch instance.
 *
 * Setup:
 *   docker run -d --rm --name ca-trackers-pg -e POSTGRES_PASSWORD=x -p 55437:5432 postgres:18
 *   TRACKERS_TEST_DATABASE_URL=postgres://postgres:x@localhost:55437/postgres \
 *     bun test packages/trackers/src/migrations.integration.test.ts
 *   docker stop ca-trackers-pg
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
import { TILE_STATE_DETAIL_KEYS, TILE_TRACKER_DETAIL_KEYS } from './providers/tile.js';
import detailLive from './providers/fixtures/tile/tile-detail-live-shape.json';

const DB_URL = process.env.TRACKERS_TEST_DATABASE_URL;
const maybeDescribe = DB_URL ? describe : describe.skip;

if (!DB_URL) {
  // eslint-disable-next-line no-console
  console.log('TRACKERS_TEST_DATABASE_URL not set — skipping trackers migration integration tests.');
}

const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const ALLOWED = new Set<string>([...TILE_STATE_DETAIL_KEYS, ...TILE_TRACKER_DETAIL_KEYS]);
const BULK_FIXES = 10_000;

/** What 001's poller stored: the tracker detail result with auth_key stripped. */
function oldPayload(
  over: { clientUuid?: string | null; dropClientUuid?: boolean; nullConnectionState?: boolean } = {}
) {
  const { auth_key: _secret, ...result } = structuredClone(detailLive.result) as Record<string, unknown> & {
    last_tile_state: Record<string, unknown>;
  };
  result.unlisted_vendor_field = 'EXAMPLE-NEW-FIELD';
  result.last_tile_state.unlisted_state_field = 'EXAMPLE-NEW-STATE-FIELD';
  if (over.nullConnectionState) result.last_tile_state.connection_state = null;
  if (over.dropClientUuid) delete result.last_tile_state.client_uuid;
  else if (over.clientUuid !== undefined) result.last_tile_state.client_uuid = over.clientUuid;
  return result;
}

maybeDescribe('migration 002 on a table that already holds fixes', () => {
  let sql: postgres.Sql;
  let only001: string;
  let trackerA: string;
  let trackerB: string;
  let fixA2: string;
  let migrationMs = 0;
  const REPORTER = detailLive.result.last_tile_state.client_uuid;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');

    // Apply 001 alone, the way the server did before this change.
    only001 = await mkdtemp(join(tmpdir(), 'trackers-mig-'));
    await copyFile(join(MIGRATIONS, '001-trackers.sql'), join(only001, '001-trackers.sql'));
    expect(await runMigrations(sql, { migrationsDir: only001, schema: 'trackers' })).toEqual(['001-trackers.sql']);

    // Old-shape rows.
    const ids = await sql<{ id: string }[]>`
      INSERT INTO trackers.trackers (provider, provider_tracker_id, name)
      VALUES ('tile', 'fake-a', 'EXAMPLE backpack'), ('tile', 'fake-b', 'EXAMPLE keys')
      RETURNING id
    `;
    trackerA = ids[0]!.id;
    trackerB = ids[1]!.id;
    const insert = (trackerId: string, hour: number, payload: unknown) => sql<{ id: string }[]>`
      INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, accuracy_meters, raw)
      VALUES (${trackerId}, ${new Date(Date.UTC(2026, 0, 1, hour))}, 0, 0, 25,
              ${sql.json(payload as postgres.JSONValue)})
      RETURNING id
    `;
    await insert(trackerA, 0, oldPayload());
    fixA2 = (await insert(trackerA, 1, oldPayload()))[0]!.id;
    await insert(trackerB, 0, oldPayload({ dropClientUuid: true }));
    await insert(trackerB, 1, oldPayload({ clientUuid: null, nullConnectionState: true }));
    // A payload with no last_tile_state and no battery_status at all.
    await insert(trackerB, 2, { name: 'EXAMPLE keys', serial_number: 'EXAMPLE-SERIAL-0001' });
    // A payload that is not an object (001's store never wrote one; the
    // migration must not fail on it). It becomes empty details, no reporter.
    await sql`
      INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, raw)
      VALUES (${trackerB}, ${new Date(Date.UTC(2026, 0, 1, 3))}, 0, 0,
              to_jsonb(${JSON.stringify(oldPayload({ clientUuid: 'fake-reporter-encoded' }))}::text))
    `;
    // Volume, to show the rewrite is fast enough for plugin startup.
    await sql`
      INSERT INTO trackers.fixes (tracker_id, fix_at, latitude, longitude, raw)
      SELECT ${trackerB}, TIMESTAMPTZ '2025-01-01' + make_interval(mins => g), 0, 0,
             ${sql.json(oldPayload() as postgres.JSONValue)}
        FROM generate_series(1, ${BULK_FIXES}) AS g
    `;
    // The denormalized newest fix, as 001's store kept it.
    await sql`
      UPDATE trackers.trackers SET last_fix_id = ${fixA2}, last_fix_at = ${new Date(Date.UTC(2026, 0, 1, 1))}
      WHERE id = ${trackerA}
    `;

    // Then 002 alone; later migrations have their own tests.
    await copyFile(join(MIGRATIONS, '002-trackers-stored-fields.sql'), join(only001, '002-trackers-stored-fields.sql'));
    const started = performance.now();
    expect(await runMigrations(sql, { migrationsDir: only001, schema: 'trackers' })).toEqual([
      '002-trackers-stored-fields.sql',
    ]);
    migrationMs = performance.now() - started;
  }, 120_000);

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await sql?.end();
    if (only001) await rm(only001, { recursive: true, force: true });
  });

  it('renames raw to details and adds the reporter columns', async () => {
    const cols = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'trackers' AND table_name IN ('fixes', 'trackers')
    `;
    const names = cols.map((c) => `${c.table_name}.${c.column_name}`);
    expect(names).toContain('fixes.details');
    expect(names).toContain('fixes.reported_by');
    expect(names).toContain('trackers.last_reported_by');
    // No column by the old payload's name survives anywhere in the schema.
    expect(cols.filter((c) => c.column_name === 'raw')).toEqual([]);
  });

  it('leaves no row with a key outside the allowlist', async () => {
    const { outside } = (await sql<{ outside: number }[]>`
      SELECT count(*)::int AS outside
        FROM trackers.fixes f, jsonb_object_keys(f.details) AS k
       WHERE NOT (k = ANY(${[...ALLOWED]}::text[]))
    `)[0]!;
    expect(outside).toBe(0);
    const { notObject } = (await sql<{ notObject: number }[]>`
      SELECT count(*)::int AS "notObject" FROM trackers.fixes WHERE jsonb_typeof(details) <> 'object'
    `)[0]!;
    expect(notObject).toBe(0);
    const { leaked } = (await sql<{ leaked: number }[]>`
      SELECT count(*)::int AS leaked FROM trackers.fixes
       WHERE details::text ~ '(EXAMPLE-NEW|EXAMPLE-SERIAL|example\\.invalid|owner_user_uuid|client_uuid|fake-reporter)'
    `)[0]!;
    expect(leaked).toBe(0);
  });

  it('keeps the allowlisted values flat, battery_status from the top level', async () => {
    const [row] = await sql<{ details: Record<string, unknown> }[]>`
      SELECT details FROM trackers.fixes WHERE id = ${fixA2}
    `;
    const expected: Record<string, unknown> = { battery_status: detailLive.result.battery_status };
    for (const k of TILE_STATE_DETAIL_KEYS) {
      expected[k] = (detailLive.result.last_tile_state as Record<string, unknown>)[k];
    }
    expect(row!.details).toEqual(expected);

    const at = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour));
    const detailsAt = async (hour: number) =>
      (await sql<{ details: Record<string, unknown> }[]>`
        SELECT details FROM trackers.fixes WHERE tracker_id = ${trackerB} AND fix_at = ${at(hour)}
      `)[0]!.details;
    // A JSON-null allowlisted key is dropped, as the provider drops it.
    const withNull = await detailsAt(1);
    expect('connection_state' in withNull).toBe(false);
    expect(withNull.owned).toBe(true);
    // No last_tile_state and no battery_status: nothing to keep.
    expect(await detailsAt(2)).toEqual({});
    // A non-object payload: empty details.
    expect(await detailsAt(3)).toEqual({});
  });

  it('fills reported_by where the old payload had the id, and only there', async () => {
    const rows = await sql<{ fix_at: Date; reported_by: string | null }[]>`
      SELECT fix_at, reported_by FROM trackers.fixes
       WHERE fix_at >= '2026-01-01' ORDER BY tracker_id = ${trackerA} DESC, fix_at
    `;
    expect(rows.map((r) => r.reported_by)).toEqual([
      REPORTER, // A, hour 0
      REPORTER, // A, hour 1
      null, // B, client_uuid absent
      null, // B, client_uuid null
      null, // B, no last_tile_state
      null, // B, a non-object payload
    ]);
    const { bulk } = (await sql<{ bulk: number }[]>`
      SELECT count(*)::int AS bulk FROM trackers.fixes WHERE fix_at < '2026-01-01' AND reported_by = ${REPORTER}
    `)[0]!;
    expect(bulk).toBe(BULK_FIXES);
  });

  it('denormalizes the newest fix reporter onto the tracker', async () => {
    const trackers = await sql<{ id: string; last_reported_by: string | null }[]>`
      SELECT id, last_reported_by FROM trackers.trackers
    `;
    expect(trackers.find((t) => t.id === trackerA)!.last_reported_by).toBe(REPORTER);
    expect(trackers.find((t) => t.id === trackerB)!.last_reported_by).toBeNull();
  });

  it(`rewrites ${BULK_FIXES} fixes well inside the 10 second plugin-startup limit`, () => {
    // eslint-disable-next-line no-console
    console.log(`migration 002 over ${BULK_FIXES + 6} fixes: ${Math.round(migrationMs)} ms`);
    expect(migrationMs).toBeLessThan(5_000);
  });

  it('PgTrackerStore writes and reads reported_by and details after the migrations', async () => {
    // The store is written against the latest schema.
    await runMigrations(sql, { migrationsDir: MIGRATIONS, schema: 'trackers' });
    const store = new PgTrackerStore(sql);
    const t = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-c', name: 'EXAMPLE bike', kind: 'TILE', isReporter: false },
      new Date('2026-02-01T00:00:00Z')
    );
    const inserted = await store.insertFix(
      t.id,
      {
        at: new Date('2026-02-01T00:00:00Z'),
        latitude: 0.001,
        longitude: 0.002,
        accuracyMeters: 30,
        reportedBy: 'fake-reporter-c',
        details: { owned: false, battery_status: 'NONE' },
      },
      new Date('2026-02-01T00:01:00Z')
    );
    expect(inserted).toMatchObject({ reported_by: 'fake-reporter-c', details: { owned: false, battery_status: 'NONE' } });
    expect('raw' in inserted!).toBe(false);

    const [fix] = await store.listFixes(t.id, { limit: 10 });
    expect(fix).toMatchObject({ reported_by: 'fake-reporter-c', details: { owned: false, battery_status: 'NONE' } });
    expect('raw' in fix!).toBe(false);
    expect((await store.getTracker(t.id))!.last_reported_by).toBe('fake-reporter-c');

    // A replay of the same fix time writes nothing.
    expect(
      await store.insertFix(
        t.id,
        { at: new Date('2026-02-01T00:00:00Z'), latitude: 0, longitude: 0, accuracyMeters: null, reportedBy: null, details: {} },
        new Date()
      )
    ).toBeNull();
  });
});
