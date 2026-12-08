import { describe, expect, it } from 'bun:test';
import type { LocationPosition } from '@jarvus/claude-assist-core';
import { judgePosition } from './validate.js';
import { MINUTE, PHONE_A, PHONE_B, PHONE_C, SECOND, StubRequester, T0, makeModule, positionBody } from './test-helpers.js';

function report(m: ReturnType<typeof makeModule>, deviceId: string, at: Date, extra: Record<string, unknown> = {}) {
  const judged = judgePosition(positionBody(deviceId, at, extra), m.clock.now());
  if (!judged.ok) throw new Error(judged.error);
  return m.location.report(judged.value);
}

async function withDevices(requesters = [new StubRequester()], requestSeconds = 60) {
  const m = makeModule({ requesters, requestSeconds });
  await m.location.register({ deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a' } });
  await m.location.register({ deviceId: PHONE_B, name: 'phone-b', platform: 'android', push: { kind: 'fcm', token: 'fake-token-b' } });
  // No push: reports on its own schedule, never asked.
  await m.location.register({ deviceId: PHONE_C, name: 'tablet-c', platform: 'android', push: null });
  return { ...m, requester: requesters[0]! };
}

describe('devices', () => {
  it('registers, re-registers with a new token, and retires; a retired device stops counting', async () => {
    const m = await withDevices();
    expect((await m.location.devices()).map((d) => d.name)).toEqual(['phone-a', 'phone-b', 'tablet-c']);

    const again = await m.location.register({ deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a2' } });
    expect(again.created).toBe(false);
    expect(again.device.push_token).toBe('fake-token-a2');
    expect(again.device.registered_at).toEqual(T0);

    expect(await m.location.retire(PHONE_B)).toBe(true);
    expect((await m.location.devices()).map((d) => d.name)).toEqual(['phone-a', 'tablet-c']);
    expect(await m.location.retire('00000000-0000-4000-8000-0000000000ff')).toBe(false);
  });

  it('says which devices can be asked, and never hands out a token', async () => {
    const m = await withDevices();
    const devices = await m.location.devices();
    expect(devices.map((d) => [d.name, d.can_ask])).toEqual([
      ['phone-a', true],
      ['phone-b', true],
      ['tablet-c', false],
    ]);
    expect(JSON.stringify(devices)).not.toContain('fake-token');
  });

  it('without a requester for its push kind, a device cannot be asked', async () => {
    const m = makeModule();
    await m.location.register({ deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a' } });
    expect((await m.location.devices())[0]!.can_ask).toBe(false);
  });
});

describe('positions', () => {
  it('stores once, replays as not created, and keeps the newest on the device', async () => {
    const m = await withDevices();
    const first = await report(m, PHONE_A, new Date(T0.getTime() - 2 * MINUTE));
    expect(first!.created).toBe(true);
    const replay = await report(m, PHONE_A, new Date(T0.getTime() - 2 * MINUTE));
    expect(replay!.created).toBe(false);
    expect(replay!.position.id).toBe(first!.position.id);
    await report(m, PHONE_A, new Date(T0.getTime() - 5 * MINUTE)); // older: not the newest
    expect((await m.location.latest(PHONE_A))!.id).toBe(first!.position.id);
    expect((await m.location.devices())[0]!.latest!.id).toBe(first!.position.id);
  });

  it('an unregistered or retired device’s position is refused, and a retired device’s positions stay', async () => {
    const m = await withDevices();
    await report(m, PHONE_B, T0);
    await m.location.retire(PHONE_B);
    expect(await report(m, PHONE_B, new Date(T0.getTime() + SECOND))).toBeNull();
    expect(await report(m, '00000000-0000-4000-8000-0000000000ff', T0)).toBeNull();
    expect(await m.location.positions({ deviceId: PHONE_B, limit: 10 })).toHaveLength(1);
  });

  it('nearest: before or after, within the window, else null', async () => {
    const m = await withDevices();
    await report(m, PHONE_A, new Date(T0.getTime() - 10 * MINUTE));
    await report(m, PHONE_A, new Date(T0.getTime() + 3 * MINUTE));
    const n = await m.location.nearest(PHONE_A, new Date(T0.getTime() - 2 * MINUTE), 15 * 60);
    expect(n!.at).toEqual(new Date(T0.getTime() + 3 * MINUTE));
    expect(await m.location.nearest(PHONE_A, new Date(T0.getTime() - 60 * MINUTE), 15 * 60)).toBeNull();
  });

  it('emits each stored position once, never a replay', async () => {
    const m = await withDevices();
    const seen: LocationPosition[] = [];
    const off = m.location.on('position', (p) => void seen.push(p));
    await report(m, PHONE_A, T0);
    await report(m, PHONE_A, T0);
    off();
    await report(m, PHONE_A, new Date(T0.getTime() - MINUTE));
    expect(seen).toHaveLength(1);
  });
});

describe('requests', () => {
  it('sends one message per device with push, with the TTL, and returns one request each', async () => {
    const m = await withDevices();
    const asked = await m.location.request('agent');
    expect(asked.map((r) => r.device_id).sort()).toEqual([PHONE_A, PHONE_B]);
    expect(asked.every((r) => r.status === 'pending' && r.reason === 'agent')).toBe(true);
    expect(asked[0]!.expires_at.getTime() - asked[0]!.sent_at.getTime()).toBe(60 * SECOND);
    expect(m.requester.sent.map((s) => s.token).sort()).toEqual(['fake-token-a', 'fake-token-b']);
    expect(m.requester.sent.every((s) => s.ttlSeconds === 60)).toBe(true);
  });

  it('a second caller inside the window joins the pending request and sends nothing', async () => {
    const m = await withDevices();
    const first = await m.location.request('agent');
    m.clock.advance(10 * SECOND);
    const [second] = await Promise.all([m.location.request('trackers:stranger-ping'), m.location.request('agent')]);
    expect(second.map((r) => r.id).sort()).toEqual(first.map((r) => r.id).sort());
    expect(m.requester.sent).toHaveLength(2);
  });

  it('a position carrying the request id marks it answered and is emitted', async () => {
    const m = await withDevices();
    const asked = await m.location.request('agent');
    const a = asked.find((r) => r.device_id === PHONE_A)!;
    const seen: LocationPosition[] = [];
    m.location.on('position', (p) => void seen.push(p));
    m.clock.advance(4 * SECOND);
    const stored = await report(m, PHONE_A, m.clock.now(), { trigger: 'request', request_id: a.id });
    const [now] = await m.location.requests([a.id]);
    expect(now).toMatchObject({ status: 'answered', position_id: stored!.position.id });
    expect(now!.answered_at).toEqual(m.clock.now());
    expect(seen.map((p) => p.request_id)).toEqual([a.id]);
    // Answered: the next request for that device is a new one.
    const next = await m.location.request('agent');
    expect(next.find((r) => r.device_id === PHONE_A)!.id).not.toBe(a.id);
  });

  it('times out after requestSeconds; a late answer is stored and marks it answered', async () => {
    const m = await withDevices([new StubRequester()], 30);
    const [r] = await m.location.request('agent');
    m.clock.advance(29 * SECOND);
    expect((await m.location.requests([r!.id]))[0]!.status).toBe('pending');
    m.clock.advance(1 * SECOND);
    expect((await m.location.requests([r!.id]))[0]!.status).toBe('timed_out');
    // Timed out: a new request is sent.
    const again = await m.location.request('agent');
    expect(again.find((x) => x.device_id === r!.device_id)!.id).not.toBe(r!.id);
    m.clock.advance(90 * SECOND);
    const late = await report(m, r!.device_id, m.clock.now(), { trigger: 'request', request_id: r!.id });
    expect(late!.created).toBe(true);
    expect((await m.location.requests([r!.id]))[0]!.status).toBe('answered');
  });

  it('unregistered clears the device’s push; it goes on reporting and is not asked', async () => {
    const requester = new StubRequester();
    requester.failures.set('fake-token-a', 'unregistered');
    const m = await withDevices([requester]);
    const asked = await m.location.request('agent');
    const a = asked.find((r) => r.device_id === PHONE_A)!;
    expect(a).toMatchObject({ status: 'failed', error: 'unregistered' });
    const device = await m.store.getDevice(PHONE_A);
    expect([device!.push_kind, device!.push_token]).toEqual([null, null]);
    expect((await report(m, PHONE_A, T0))!.created).toBe(true);
    requester.sent.length = 0;
    m.clock.advance(61 * SECOND); // phone-b's request has timed out
    await m.location.request('agent');
    expect(requester.sent.map((s) => s.token)).toEqual(['fake-token-b']);
  });

  it('another error is recorded on the request, which is not pending', async () => {
    const requester = new StubRequester();
    requester.failures.set('fake-token-b', 'failed');
    const m = await withDevices([requester]);
    const asked = await m.location.request('agent');
    const b = asked.find((r) => r.device_id === PHONE_B)!;
    expect(b).toMatchObject({ status: 'failed', error: 'stub: push service unavailable' });
    expect((await m.store.getDevice(PHONE_B))!.push_token).toBe('fake-token-b');
    // Not pending: the next caller sends again instead of joining it.
    requester.failures.clear();
    const next = await m.location.request('agent');
    expect(next.find((r) => r.device_id === PHONE_B)).toMatchObject({ status: 'pending' });
    expect(requester.sent.filter((s) => s.token === 'fake-token-b')).toHaveLength(2);
  });

  it('with no requester: stores positions and asks nothing', async () => {
    const m = makeModule();
    await m.location.register({ deviceId: PHONE_A, name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a' } });
    expect((await report(m, PHONE_A, T0))!.created).toBe(true);
    expect(await m.location.request('agent')).toEqual([]);
    expect(m.store.requests).toHaveLength(0);
  });

  it('a replayed position that names a request still answers it, and is emitted once then', async () => {
    const m = await withDevices();
    // A cached fix: the app already sent it as a periodic position.
    const periodic = await report(m, PHONE_A, T0);
    const [a] = (await m.location.request('agent')).filter((r) => r.device_id === PHONE_A);
    const seen: LocationPosition[] = [];
    m.location.on('position', (p) => void seen.push(p));
    const replay = await report(m, PHONE_A, T0, { trigger: 'request', request_id: a!.id });
    expect(replay!.created).toBe(false);
    expect((await m.location.requests([a!.id]))[0]).toMatchObject({ status: 'answered', position_id: periodic!.position.id });
    expect(seen.map((p) => [p.id, p.request_id])).toEqual([[periodic!.position.id, a!.id]]);
    // Replayed again: already answered, nothing more is emitted.
    await report(m, PHONE_A, T0, { trigger: 'request', request_id: a!.id });
    expect(seen).toHaveLength(1);
  });

  it('position(id) reads one stored position', async () => {
    const m = await withDevices();
    const stored = await report(m, PHONE_A, T0);
    expect((await m.location.position(stored!.position.id))!.at).toEqual(T0);
    expect(await m.location.position('00000000-0000-4000-8000-0000000000ff')).toBeNull();
    expect(await m.location.position('not-a-uuid')).toBeNull();
  });

  it('waitForAnswers does not miss an answer stored while it reads the requests', async () => {
    const m = await withDevices();
    const [r] = (await m.location.request('agent')).filter((x) => x.device_id === PHONE_A);
    const read = m.store.getRequests.bind(m.store);
    let first = true;
    m.store.getRequests = async (ids) => {
      const rows = await read(ids);
      if (first) {
        first = false;
        // Answered after the rows were read, before the listener would have been added.
        await report(m, PHONE_A, m.clock.now(), { trigger: 'request', request_id: r!.id });
      }
      return rows;
    };
    const started = Date.now();
    await m.location.waitForAnswers([r!.id], 5_000);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('waitForAnswers resolves on the last answer, without waiting out the timer', async () => {
    const m = await withDevices();
    const asked = await m.location.request('agent');
    const started = Date.now();
    const waiting = m.location.waitForAnswers(asked.map((r) => r.id), 20_000);
    for (const r of asked) await report(m, r.device_id, m.clock.now(), { trigger: 'request', request_id: r.id });
    await waiting;
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
