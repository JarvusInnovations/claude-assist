/**
 * PgTrackerStore.recentFixes (the motion route's one read) against a real,
 * throwaway Postgres. Self-skips unless TRACKERS_TEST_DATABASE_URL is set. The
 * `trackers` schema is dropped and rebuilt, so never point this at anything
 * but a scratch instance.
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
const T0 = new Date(Date.UTC(2026, 0, 1, 12));
const MIN = 60_000;

maybeDescribe('PgTrackerStore.recentFixes', () => {
  let sql: postgres.Sql;
  let store: PgTrackerStore;
  let bag: string;
  let car: string;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await runMigrations(sql, { migrationsDir: MIGRATIONS, schema: 'trackers' });
    store = new PgTrackerStore(sql);
    const up = (id: string) =>
      store.upsertTracker({ provider: 'tile', providerTrackerId: id, name: `EXAMPLE ${id}`, kind: 'TILE', isReporter: false }, T0);
    bag = (await up('fake-bag')).id;
    car = (await up('fake-car')).id;
    await up('fake-keys');
    const put = (tracker: string, minutesAgo: number) =>
      store.insertFix(
        tracker,
        { at: new Date(T0.getTime() - minutesAgo * MIN), latitude: 10, longitude: 20, accuracyMeters: 10, reportedBy: 'fake-stranger', details: { speed: 2 } },
        T0
      );
    for (const m of [5, 15, 25, 90]) await put(bag, m);
    for (const m of [1, 2, 3, 4]) await put(car, m);
  });

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await sql?.end();
  });

  it('reads every tracker since a time, newest first, capped per tracker', async () => {
    const rows = await store.recentFixes(new Date(T0.getTime() - 60 * MIN), 3);
    const bagRows = rows.filter((r) => r.tracker_id === bag);
    const carRows = rows.filter((r) => r.tracker_id === car);
    expect(bagRows.map((r) => (T0.getTime() - r.fix_at.getTime()) / MIN)).toEqual([5, 15, 25]);
    expect(carRows.map((r) => (T0.getTime() - r.fix_at.getTime()) / MIN)).toEqual([1, 2, 3]);
    expect(rows).toHaveLength(6);
    expect(bagRows[0]!.details).toEqual({ speed: 2 });
  });
});
