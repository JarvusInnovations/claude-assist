/**
 * Migration 005 (trackers.location_asks) and the ask side of PgTrackerStore
 * against a real, throwaway Postgres. Self-skips unless
 * TRACKERS_TEST_DATABASE_URL is set. The `trackers` schema is dropped and
 * rebuilt, so never point this at anything but a scratch instance.
 *
 * Every id, name and value below is invented.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '@jarvus/claude-assist-core';
import { PgTrackerStore } from './store.js';

const DB_URL = process.env.TRACKERS_TEST_DATABASE_URL;
const maybeDescribe = DB_URL ? describe : describe.skip;
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const REQUEST_1 = '00000000-0000-4000-9000-000000000001';
const REQUEST_2 = '00000000-0000-4000-9000-000000000002';

maybeDescribe('migration 005: location asks', () => {
  let sql: postgres.Sql;
  let store: PgTrackerStore;
  let fixId: string;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    const applied = await runMigrations(sql, { migrationsDir: MIGRATIONS, schema: 'trackers' });
    expect(applied.at(-1)).toBe('005-trackers-location-asks.sql');
    store = new PgTrackerStore(sql);
    const tracker = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false },
      new Date(Date.UTC(2026, 0, 1))
    );
    const fix = await store.insertFix(
      tracker.id,
      { at: new Date(Date.UTC(2026, 0, 1, 1)), latitude: 10, longitude: 20, accuracyMeters: 30, reportedBy: 'fake-stranger', details: {} },
      new Date(Date.UTC(2026, 0, 1, 1))
    );
    fixId = fix!.id;
  });

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await sql?.end();
  });

  it('records asks once per (fix, request) and finds the fix by request', async () => {
    const t = new Date(Date.UTC(2026, 0, 1, 1, 0, 5));
    await store.recordLocationAsks(fixId, [REQUEST_1, REQUEST_2], t);
    await store.recordLocationAsks(fixId, [REQUEST_1], new Date(t.getTime() + 1000));
    const asks = await store.locationAsks(fixId);
    expect(asks.map((a) => a.request_id).sort()).toEqual([REQUEST_1, REQUEST_2]);
    expect(asks.every((a) => a.asked_at.getTime() === t.getTime())).toBe(true);
    expect(await store.fixIdsForLocationRequest(REQUEST_2)).toEqual([fixId]);
    expect(await store.fixIdsForLocationRequest('not-a-uuid')).toEqual([]);
    expect(await store.fixIdsForLocationRequest('00000000-0000-4000-9000-0000000000ff')).toEqual([]);
  });
});
