import { describe, expect, it } from 'bun:test';
import Fastify from 'fastify';
import type { Scheduler } from '@jarvus/claude-assist-core';
import locationPlugin from './index.js';
import { registerLocationRoutes } from './routes.js';
import { MINUTE, PHONE_A, PHONE_B, SECOND, StubRequester, T0, makeModule, positionBody } from './test-helpers.js';

async function app(options: { requesters?: StubRequester[]; requestSeconds?: number } = {}) {
  const m = makeModule(options);
  const server = Fastify();
  await server.register(registerLocationRoutes, { location: m.location, now: m.clock.now });
  const register = (id: string, body: Record<string, unknown>) =>
    server.inject({ method: 'PUT', url: `/location/devices/${id}`, payload: body });
  const post = (payload: unknown) => server.inject({ method: 'POST', url: '/location/positions', payload: payload as object });
  return { ...m, server, register, post };
}

const PHONE = { name: 'phone-a', platform: 'android', push: { kind: 'fcm', token: 'fake-token-a' } };

describe('devices', () => {
  it('PUT registers (201), re-registers with a new token (200), DELETE retires (204), then 404', async () => {
    const { register, server, store } = await app();
    const first = await register(PHONE_A, PHONE);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ created: true, device: { device_id: PHONE_A, name: 'phone-a', push_kind: 'fcm' } });
    expect(first.body).not.toContain('fake-token');

    const again = await register(PHONE_A, { ...PHONE, push: { kind: 'fcm', token: 'fake-token-a2' } });
    expect(again.statusCode).toBe(200);
    expect(again.json().created).toBe(false);
    expect((await store.getDevice(PHONE_A))!.push_token).toBe('fake-token-a2');

    expect((await server.inject({ method: 'DELETE', url: `/location/devices/${PHONE_A}` })).statusCode).toBe(204);
    expect((await store.getDevice(PHONE_A))!.retired_at).not.toBeNull();
    const unknown = await server.inject({ method: 'DELETE', url: '/location/devices/00000000-0000-4000-8000-0000000000ff' });
    expect(unknown.statusCode).toBe(404);
  });

  it('PUT rejects a bad body or a device id that is not a UUID', async () => {
    const { register } = await app();
    expect((await register(PHONE_A, { platform: 'android' })).statusCode).toBe(400);
    expect((await register(PHONE_A, { ...PHONE, push: { kind: 'fcm' } })).statusCode).toBe(400);
    expect((await register('not-a-uuid', PHONE)).statusCode).toBe(400);
  });

  it('GET /location/devices: newest position, its age, can_ask; no token', async () => {
    const { register, post, server, clock } = await app({ requesters: [new StubRequester()] });
    await register(PHONE_A, PHONE);
    await register(PHONE_B, { name: 'phone-b', platform: 'android' });
    await post(positionBody(PHONE_A, new Date(T0.getTime() - 2 * MINUTE)));
    clock.advance(0);
    const res = await server.inject({ url: '/location/devices' });
    const body = res.json();
    expect(body.count).toBe(2);
    expect(body.devices.map((d: { name: string; can_ask: boolean; age_seconds: number | null }) => [d.name, d.can_ask, d.age_seconds])).toEqual([
      ['phone-a', true, 120],
      ['phone-b', false, null],
    ]);
    expect(body.devices[0].last_position).toMatchObject({ latitude: 10, longitude: 20, accuracy_meters: 12, trigger: 'periodic' });
    expect(res.body).not.toContain('fake-token');
  });
});

describe('POST /location/positions', () => {
  it('201 once, 200 on replay', async () => {
    const { register, post } = await app();
    await register(PHONE_A, PHONE);
    const body = positionBody(PHONE_A, '2026-01-01T07:00:00-05:00', { altitude_meters: 30, speed_mps: 1.5, heading_degrees: 90 });
    const first = await post(body);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({
      replayed: false,
      position: { device_id: PHONE_A, at: '2026-01-01T12:00:00.000Z', altitude_meters: 30, speed_mps: 1.5, heading_degrees: 90 },
    });
    const replay = await post(body);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ replayed: true, position: { id: first.json().position.id } });
  });

  it('rejects a time with no offset, a time six minutes ahead, and an unknown trigger', async () => {
    const { register, post } = await app();
    await register(PHONE_A, PHONE);
    const noOffset = await post(positionBody(PHONE_A, '2026-01-01T12:00:00'));
    expect(noOffset.statusCode).toBe(400);
    expect(noOffset.json().error).toContain('UTC offset');
    const ahead = await post(positionBody(PHONE_A, new Date(T0.getTime() + 6 * MINUTE)));
    expect(ahead.statusCode).toBe(400);
    expect(ahead.json().error).toContain('five minutes');
    // Five minutes ahead is still accepted.
    expect((await post(positionBody(PHONE_A, new Date(T0.getTime() + 5 * MINUTE)))).statusCode).toBe(201);
    const trigger = await post(positionBody(PHONE_A, T0, { trigger: 'geofence' }));
    expect(trigger.statusCode).toBe(400);
    expect(trigger.json().error).toContain('trigger');
    // A request position names its request.
    expect((await post(positionBody(PHONE_A, T0, { trigger: 'request' }))).statusCode).toBe(400);
    // accuracy_meters may be null.
    expect((await post(positionBody(PHONE_A, new Date(T0.getTime() - MINUTE), { accuracy_meters: null }))).statusCode).toBe(201);
  });

  it('404 for an unregistered or retired device', async () => {
    const { register, post, server } = await app();
    expect((await post(positionBody(PHONE_A, T0))).statusCode).toBe(404);
    await register(PHONE_A, PHONE);
    await server.inject({ method: 'DELETE', url: `/location/devices/${PHONE_A}` });
    expect((await post(positionBody(PHONE_A, T0))).statusCode).toBe(404);
  });

  it('a batch stores the new ones, counts the replays, and judges each on its own', async () => {
    const { register, post, server } = await app();
    await register(PHONE_A, PHONE);
    await post(positionBody(PHONE_A, new Date(T0.getTime() - 3 * MINUTE)));
    const res = await post({
      positions: [
        positionBody(PHONE_A, new Date(T0.getTime() - 3 * MINUTE)), // replay
        positionBody(PHONE_A, new Date(T0.getTime() - 2 * MINUTE)),
        positionBody(PHONE_A, new Date(T0.getTime() - 1 * MINUTE)),
        positionBody(PHONE_A, '2026-01-01T11:00:00'), // no offset
        positionBody(PHONE_B, T0), // not registered
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<object>()).toEqual({
      stored: 2,
      replayed: 1,
      rejected: [
        { index: 3, status: 400, error: expect.stringContaining('UTC offset') },
        { index: 4, status: 404, error: 'Device not registered' },
      ],
    });
    const trail = (await server.inject({ url: `/location/positions?device_id=${PHONE_A}` })).json();
    expect(trail.count).toBe(3);
  });

  it('a batch of more than 500 is refused whole', async () => {
    const { register, post } = await app();
    await register(PHONE_A, PHONE);
    const positions = Array.from({ length: 501 }, (_, i) => positionBody(PHONE_A, new Date(T0.getTime() - i * SECOND)));
    expect((await post({ positions })).statusCode).toBe(400);
    expect((await post({ positions: positions.slice(0, 500) })).json()).toMatchObject({ stored: 500, replayed: 0 });
  });
});

describe('GET /location/positions', () => {
  it('the trail, newest first, with since/until/limit', async () => {
    const { register, post, server } = await app();
    await register(PHONE_A, PHONE);
    for (const m of [3, 2, 1]) await post(positionBody(PHONE_A, new Date(T0.getTime() - m * MINUTE)));
    const all = (await server.inject({ url: '/location/positions' })).json();
    expect(all.positions.map((p: { at: string }) => p.at)).toEqual([
      '2026-01-01T11:59:00.000Z',
      '2026-01-01T11:58:00.000Z',
      '2026-01-01T11:57:00.000Z',
    ]);
    const windowed = (
      await server.inject({ url: '/location/positions?since=2026-01-01T11:57:30Z&until=2026-01-01T11:59:30Z&limit=1' })
    ).json();
    expect(windowed.positions.map((p: { at: string }) => p.at)).toEqual(['2026-01-01T11:59:00.000Z']);
    expect((await server.inject({ url: '/location/positions?since=nope' })).statusCode).toBe(400);
  });
});

describe('requests', () => {
  it('POST /location/requests asks with reason agent; without wait it returns at once', async () => {
    const requester = new StubRequester();
    const { register, server } = await app({ requesters: [requester] });
    await register(PHONE_A, PHONE);
    const res = await server.inject({ method: 'POST', url: '/location/requests' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0]).toMatchObject({ device_id: PHONE_A, reason: 'agent', status: 'pending', position_id: null });
    expect(body.positions).toEqual([]);
    expect(requester.sent).toHaveLength(1);
  });

  it('with wait, holds until the answer arrives and returns its position', async () => {
    const requester = new StubRequester();
    const { register, server, location, clock } = await app({ requesters: [requester] });
    await register(PHONE_A, PHONE);
    // The phone answers shortly after the push goes out.
    const original = requester.request.bind(requester);
    requester.request = async (token, requestId, ttl) => {
      await original(token, requestId, ttl);
      setTimeout(() => {
        void server.inject({
          method: 'POST',
          url: '/location/positions',
          payload: positionBody(PHONE_A, clock.now(), { trigger: 'request', request_id: requestId }),
        });
      }, 20);
    };
    const res = await server.inject({ method: 'POST', url: '/location/requests?wait=20' });
    const body = res.json();
    expect(body.requests[0]).toMatchObject({ status: 'answered' });
    expect(body.positions).toHaveLength(1);
    expect(body.positions[0]).toMatchObject({ device_id: PHONE_A, trigger: 'request', request_id: body.requests[0].id });
    expect(body.requests[0].position_id).toBe(body.positions[0].id);
    expect(location.requestSeconds).toBe(60);
  });

  it('wait above 30 is refused; with no device that can be asked, nothing is sent', async () => {
    const { server } = await app();
    expect((await server.inject({ method: 'POST', url: '/location/requests?wait=31' })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/location/requests?wait=1' })).json<object>()).toEqual({ requests: [], positions: [] });
  });

  it('GET /location/requests lists recent requests and how each ended', async () => {
    const requester = new StubRequester();
    requester.failures.set('fake-token-b', 'unregistered');
    const { register, server, clock } = await app({ requesters: [requester] });
    await register(PHONE_A, PHONE);
    await register(PHONE_B, { name: 'phone-b', platform: 'android', push: { kind: 'fcm', token: 'fake-token-b' } });
    await server.inject({ method: 'POST', url: '/location/requests' });
    clock.advance(2 * MINUTE);
    const body = (await server.inject({ url: '/location/requests?limit=10' })).json();
    expect(body.count).toBe(2);
    const byDevice = Object.fromEntries(body.requests.map((r: { device_id: string; status: string }) => [r.device_id, r.status]));
    expect(byDevice).toEqual({ [PHONE_A]: 'timed_out', [PHONE_B]: 'failed' });
  });
});

describe('boot', () => {
  it('with no key file: boots, decorates fastify.location, registers the routes, says nothing is asked', async () => {
    const lines: Array<{ msg: string }> = [];
    const server = Fastify({
      logger: { level: 'info', stream: { write: (s: string) => void lines.push(JSON.parse(s)) } },
    });
    const scheduler: Scheduler = { register: () => {}, list: () => [], trigger: async () => {}, stop: () => {} };
    server.decorate('scheduler', scheduler);
    // Booting never queries; a throwing stand-in proves it.
    server.decorate('sql', new Proxy(() => {}, { apply: () => { throw new Error('no database in this test'); } }) as never);
    await server.register(locationPlugin, { locationConfig: {} });
    await server.ready();
    expect(server.location).toBeDefined();
    for (const [method, url] of [
      ['PUT', '/location/devices/:device_id'],
      ['DELETE', '/location/devices/:device_id'],
      ['POST', '/location/positions'],
      ['GET', '/location/devices'],
      ['GET', '/location/positions'],
      ['POST', '/location/requests'],
      ['GET', '/location/requests'],
    ] as const) {
      expect(server.hasRoute({ method, url })).toBe(true);
    }
    expect(lines.some((l) => l.msg.includes('LOCATION_FCM_SERVICE_ACCOUNT_FILE unset'))).toBe(true);
    await server.close();
  });

  it('with a key that cannot sign: boots with no requester and says so', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'location-boot-'));
    const keyFile = join(dir, 'key.json');
    await writeFile(
      keyFile,
      JSON.stringify({ project_id: 'example-project', client_email: 'sender@example.com', private_key: 'not a key' })
    );
    const lines: Array<{ msg: string; requesters?: string[] }> = [];
    const server = Fastify({
      logger: { level: 'info', stream: { write: (s: string) => void lines.push(JSON.parse(s)) } },
    });
    server.decorate('sql', new Proxy(() => {}, { apply: () => { throw new Error('no database in this test'); } }) as never);
    await server.register(locationPlugin, { locationConfig: { fcmServiceAccountFile: keyFile } });
    await server.ready();
    expect(lines.some((l) => l.msg.includes('key file is unusable'))).toBe(true);
    expect(lines.find((l) => l.msg === 'Location module loaded')!.requesters).toEqual([]);
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('with an unreadable key file: boots and says the key file is unusable', async () => {
    const lines: Array<{ msg: string }> = [];
    const server = Fastify({
      logger: { level: 'info', stream: { write: (s: string) => void lines.push(JSON.parse(s)) } },
    });
    server.decorate('sql', new Proxy(() => {}, { apply: () => { throw new Error('no database in this test'); } }) as never);
    await server.register(locationPlugin, { locationConfig: { fcmServiceAccountFile: '/nonexistent/key.json' } });
    await server.ready();
    expect(lines.some((l) => l.msg.includes('key file is unusable'))).toBe(true);
    await server.close();
  });
});
