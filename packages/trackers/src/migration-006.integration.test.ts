/**
 * Migration 006 (trackers.conditions.decision) and the condition side of
 * PgTrackerStore against a real, throwaway Postgres. Self-skips unless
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

maybeDescribe('migration 006: condition decision', () => {
  let sql: postgres.Sql;
  let store: PgTrackerStore;
  let trackerId: string;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    const applied = await runMigrations(sql, { migrationsDir: MIGRATIONS, schema: 'trackers' });
    expect(applied).toContain('006-trackers-condition-decision.sql');
    store = new PgTrackerStore(sql);
    const tracker = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false },
      new Date(Date.UTC(2026, 0, 1))
    );
    trackerId = tracker.id;
  });

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS trackers CASCADE');
    await sql?.end();
  });

  it('keeps a decision as an object and reads it back on every read path', async () => {
    const decision = { fix_id: 'fake-fix', ask: { status: 'no-answer', requests: 1 }, newest_own: { counted: false, reason: 'too-old' } };
    const opened = await store.openCondition({
      trackerId,
      rule: 'stranger-ping',
      priority: 'interrupt',
      openedAt: new Date(Date.UTC(2026, 0, 1, 1)),
      openedFixId: null,
      decision,
    });
    expect(opened.decision).toEqual(decision);
    expect((await store.getOpenCondition(trackerId, 'stranger-ping'))!.decision).toEqual(decision);
    expect((await store.listConditions({ openOnly: true, limit: 10 }))[0]!.decision).toEqual(decision);
  });

  it('a condition opened without one has a null decision', async () => {
    const opened = await store.openCondition({
      trackerId,
      rule: 'stale',
      priority: 'notice',
      openedAt: new Date(Date.UTC(2026, 0, 1, 2)),
      openedFixId: null,
    });
    expect(opened.decision).toBeNull();
    expect((await store.getOpenCondition(trackerId, 'stale'))!.decision).toBeNull();
  });
});
