/**
 * The migration and PgLocationStore against a real, throwaway Postgres.
 * Self-skips unless LOCATION_TEST_DATABASE_URL is set. The `location` schema
 * is dropped and rebuilt, so never point this at anything but a scratch
 * instance.
 *
 * Every id, name, token and coordinate below is invented.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import postgres from 'postgres';
import { runMigrations } from '@jarvus/claude-assist-core';
import { LocationModule } from './service.js';
import { PgLocationStore } from './store.js';
import { MINUTE, PHONE_A, PHONE_B, SECOND, StubRequester, T0, silentLog } from './test-helpers.js';
import type { PositionInput } from './types.js';

const DB_URL = process.env.LOCATION_TEST_DATABASE_URL;
const maybeDescribe = DB_URL ? describe : describe.skip;
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');

const position = (deviceId: string, at: Date, extra: Partial<PositionInput> = {}): PositionInput => ({
  device_id: deviceId,
  at,
  latitude: 10.0,
  longitude: 20.0,
  accuracy_meters: 12,
  altitude_meters: null,
  speed_mps: null,
  heading_degrees: null,
  trigger: 'periodic',
  request_id: null,
  ...extra,
});

maybeDescribe('PgLocationStore', () => {
  let sql: postgres.Sql;
  let store: PgLocationStore;

  beforeAll(async () => {
    sql = postgres(DB_URL!, { max: 2, onnotice: () => {} });
    await sql.unsafe('DROP SCHEMA IF EXISTS location CASCADE');
    expect(await runMigrations(sql, { migrationsDir: MIGRATIONS, schema: 'location' })).toEqual(['001-location.sql']);
    store = new PgLocationStore(sql);
  });

  afterAll(async () => {
    await sql?.unsafe('DROP SCHEMA IF EXISTS location CASCADE');
    await sql?.end();
  });

  it('upserts devices, says when one is new, and retires', async () => {
    const first = await store.upsertDevice({ deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a' } }, T0);
    expect(first.created).toBe(true);
    const again = await store.upsertDevice(
      { deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a2' } },
      new Date(T0.getTime() + MINUTE)
    );
    expect(again.created).toBe(false);
    expect(again.device.push_token).toBe('fake-token-a2');
    expect(again.device.registered_at).toEqual(T0);
    await store.upsertDevice({ deviceId: PHONE_B, name: 'phone-b', platform: 'android', push: null }, T0);
    expect(await store.retireDevice(PHONE_B, T0)).toBe(true);
    expect(await store.retireDevice('00000000-0000-4000-8000-0000000000ff', T0)).toBe(false);
    expect((await store.listDevices()).map((d) => d.name)).toEqual(['phone-a']);
    await store.clearPush(PHONE_A, T0);
    const cleared = await store.getDevice(PHONE_A);
    expect([cleared!.push_kind, cleared!.push_token]).toEqual([null, null]);
  });

  it('inserts positions once, keeps the newest on the device, and finds the nearest', async () => {
    const a = await store.insertPosition(position(PHONE_A, new Date(T0.getTime() - 10 * MINUTE)), T0);
    expect(a.created).toBe(true);
    const replay = await store.insertPosition(position(PHONE_A, new Date(T0.getTime() - 10 * MINUTE), { latitude: 11 }), T0);
    expect(replay).toMatchObject({ created: false, position: { id: a.position.id, latitude: 10 } });
    const b = await store.insertPosition(position(PHONE_A, new Date(T0.getTime() + 3 * MINUTE), { speed_mps: 1.5 }), T0);
    await store.insertPosition(position(PHONE_A, new Date(T0.getTime() - 20 * MINUTE)), T0);
    expect((await store.getDevice(PHONE_A))!.last_position_id).toBe(b.position.id);
    expect((await store.latestPosition(PHONE_A))!.id).toBe(b.position.id);
    expect((await store.nearestPosition(PHONE_A, new Date(T0.getTime() - 2 * MINUTE), 15 * MINUTE))!.id).toBe(b.position.id);
    expect((await store.nearestPosition(PHONE_A, new Date(T0.getTime() - 8 * MINUTE), 15 * MINUTE))!.id).toBe(a.position.id);
    expect(await store.nearestPosition(PHONE_A, new Date(T0.getTime() - 60 * MINUTE), 15 * MINUTE)).toBeNull();
    const trail = await store.listPositions({ deviceId: PHONE_A, since: new Date(T0.getTime() - 15 * MINUTE), limit: 10 });
    expect(trail.map((p) => p.id)).toEqual([b.position.id, a.position.id]);
    expect(trail[0]!.speed_mps).toBe(1.5);
  });

  it('requests: pending, answered (late too), failed', async () => {
    await store.upsertDevice({ deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a' } }, T0);
    const requester = new StubRequester();
    let now = new Date(T0.getTime() + 30 * MINUTE);
    const location = new LocationModule({ store, requesters: [requester], requestSeconds: 60, log: silentLog, now: () => now });
    const [r] = await location.request('agent');
    expect(r!.status).toBe('pending');
    expect((await location.request('agent'))[0]!.id).toBe(r!.id);
    now = new Date(now.getTime() + 90 * SECOND);
    expect((await location.requests([r!.id]))[0]!.status).toBe('timed_out');
    const late = await location.report(position(PHONE_A, now, { trigger: 'request', request_id: r!.id }));
    expect((await location.requests([r!.id]))[0]).toMatchObject({ status: 'answered', position_id: late!.position.id });

    requester.failures.set('fake-token-a', 'failed');
    const [failed] = await location.request('agent');
    expect(failed).toMatchObject({ status: 'failed', error: 'stub: push service unavailable' });
    expect((await location.listRequests({ limit: 10 })).map((x) => x.status)).toEqual(['failed', 'answered']);
  });
});
