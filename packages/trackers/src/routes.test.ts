import { describe, expect, it } from 'bun:test';
import Fastify from 'fastify';
import type { Scheduler } from '@jarvus/claude-assist-core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import trackersPlugin, { heartbeatThreshold, historyHeartbeatThreshold, pollCron, TRACKERS_HISTORY, TRACKERS_POLL } from './index.js';
import { MemoryTrackerStore } from './memory-store.js';
import { registerTrackerRoutes } from './routes.js';
import { parseRules } from './rules-file.js';

const T0 = new Date('2026-01-01T00:00:00Z');
const HOUR = 60 * 60 * 1000;

async function seeded() {
  const store = new MemoryTrackerStore();
  const bike = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'fake-1', name: 'EXAMPLE bike', kind: 'TILE', isReporter: false }, T0);
  await store.upsertTracker({ provider: 'tile', providerTrackerId: 'fake-2', name: 'EXAMPLE keys', kind: 'TILE', isReporter: false }, T0);
  for (const h of [0, 1, 2]) {
    await store.insertFix(
      bike.id,
      {
        at: new Date(T0.getTime() + h * HOUR),
        latitude: 0.001 * h,
        longitude: 0,
        accuracyMeters: 30,
        reportedBy: h === 1 ? null : `fake-reporter-${h}`,
        details: { owned: h !== 1, client_rssi: -60 - h },
      },
      T0
    );
  }
  await store.openCondition({ trackerId: bike.id, rule: 'stale', priority: 'notice', openedAt: T0, openedFixId: null });
  const app = Fastify();
  await app.register(registerTrackerRoutes, { store, now: () => new Date(T0.getTime() + 3 * HOUR) });
  return { app, store, bike };
}

describe('routes', () => {
  it('GET /trackers lists every tracker with its newest fix, age and open conditions', async () => {
    const { app } = await seeded();
    const res = await app.inject({ method: 'GET', url: '/trackers' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.count).toBe(2);
    const bike = body.trackers.find((t: { name: string }) => t.name === 'EXAMPLE bike');
    expect(bike.last_fix).toMatchObject({
      latitude: 0.002,
      accuracy_meters: 30,
      reported_by: 'fake-reporter-2',
      age_seconds: 3600,
    });
    expect(JSON.stringify(body)).not.toContain('"raw"');
    expect(bike.open_conditions).toHaveLength(1);
    const keys = body.trackers.find((t: { name: string }) => t.name === 'EXAMPLE keys');
    expect(keys.last_fix).toBeNull();
  });

  it('GET /trackers/:id/fixes returns the log newest first, with since/until/limit', async () => {
    const { app, bike } = await seeded();
    const all = (await app.inject({ method: 'GET', url: `/trackers/${bike.id}/fixes` })).json();
    expect(all.fixes.map((f: { latitude: number }) => f.latitude)).toEqual([0.002, 0.001, 0]);
    // Each fix carries its reporter (null when the vendor gave none) and details.
    expect(all.fixes.map((f: { reported_by: string | null }) => f.reported_by)).toEqual([
      'fake-reporter-2',
      null,
      'fake-reporter-0',
    ]);
    expect(all.fixes[0].details).toEqual({ owned: true, client_rssi: -62 });
    for (const f of all.fixes) expect('raw' in f).toBe(false);
    expect(all.fixes.map((f: { source: string }) => f.source)).toEqual(['poll', 'poll', 'poll']);

    const windowed = (
      await app.inject({
        method: 'GET',
        url: `/trackers/${bike.id}/fixes?since=2026-01-01T00:30:00Z&until=2026-01-01T02:00:00Z&limit=1`,
      })
    ).json();
    expect(windowed.fixes).toHaveLength(1);
    expect(windowed.fixes[0].latitude).toBe(0.002);

    expect((await app.inject({ method: 'GET', url: `/trackers/${bike.id}/fixes?since=garbage` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/trackers/not-a-uuid/fixes' })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/trackers/00000000-0000-4000-8000-000000000000/fixes' })).statusCode
    ).toBe(404);
  });

  it('GET /trackers/conditions?open=true returns only open conditions', async () => {
    const { app, store, bike } = await seeded();
    const closed = await store.openCondition({ trackerId: bike.id, rule: 'left-zone', priority: 'interrupt', openedAt: T0, openedFixId: null });
    await store.closeCondition(closed.id, T0);
    const open = (await app.inject({ method: 'GET', url: '/trackers/conditions?open=true' })).json();
    expect(open.count).toBe(1);
    const recent = (await app.inject({ method: 'GET', url: '/trackers/conditions' })).json();
    expect(recent.count).toBe(2);
  });
});

describe('estimate and map routes', () => {
  async function scatter() {
    const store = new MemoryTrackerStore();
    const bag = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-3', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false },
      T0
    );
    // Five fixes around 0,0 from strangers, one stray far away.
    const points = [
      [0, 0],
      [0.0002, 0.0001],
      [-0.0002, 0.0001],
      [0.03, 0], // stray, about 3.3 km off
      [0.0001, -0.0002],
      [-0.0001, -0.0001],
    ];
    for (const [i, [lat, lon]] of points.entries()) {
      await store.insertFix(
        bag.id,
        {
          at: new Date(T0.getTime() + (points.length - i) * HOUR),
          latitude: lat!,
          longitude: lon!,
          accuracyMeters: 25,
          reportedBy: 'fake-stranger',
          details: {},
        },
        T0
      );
    }
    const rules = { current: async () => parseRules({ trackers: [{ match: { name: 'EXAMPLE bag' } }] }) };
    const app = Fastify();
    await app.register(registerTrackerRoutes, {
      store,
      rules,
      now: () => new Date(T0.getTime() + 10 * HOUR),
      map: { tileUrl: 'https://tiles.example.invalid/{z}/{x}/{y}.png', attribution: 'EXAMPLE tiles' },
    });
    return { app, bag };
  }

  it('GET /trackers/:id/estimate answers the cluster, with the fixes used and skipped', async () => {
    const { app, bag } = await scatter();
    const res = await app.inject({ url: `/trackers/${bag.id}/estimate` });
    expect(res.statusCode).toBe(200);
    const e = res.json();
    expect(e).toMatchObject({ tracker_id: bag.id, basis: 'median', used: 5, skipped: 1 });
    expect(Math.abs(e.latitude)).toBeLessThan(0.0003);
    expect(e.used_fix_ids).toHaveLength(5);
    expect(e.skipped_fix_ids).toHaveLength(1);

    const since = (await app.inject({ url: `/trackers/${bag.id}/estimate?since=2026-01-01T04:30:00Z` })).json();
    expect(since).toMatchObject({ basis: 'newest', used: 2 });
    expect((await app.inject({ url: `/trackers/${bag.id}/estimate?since=nope` })).statusCode).toBe(400);
    expect((await app.inject({ url: '/trackers/00000000-0000-4000-8000-000000000000/estimate' })).statusCode).toBe(404);
  });

  it('GET /trackers carries watched, is_reporter and the configured tile server', async () => {
    const { app } = await scatter();
    const body = (await app.inject({ url: '/trackers' })).json();
    expect(body.map).toEqual({ tile_url: 'https://tiles.example.invalid/{z}/{x}/{y}.png', attribution: 'EXAMPLE tiles' });
    expect(body.trackers[0]).toMatchObject({ name: 'EXAMPLE bag', watched: true, is_reporter: false });
    expect(body.trackers[0].last_fix.reporter_class).toBe('other');
  });

  it('defaults to OpenStreetMap tiles and its attribution, and watches nothing without rules', async () => {
    const { app } = await seeded();
    const body = (await app.inject({ url: '/trackers' })).json();
    expect(body.map.tile_url).toBe('https://tile.openstreetmap.org/{z}/{x}/{y}.png');
    expect(body.map.attribution).toContain('OpenStreetMap');
    expect(body.trackers.every((t: { watched: boolean }) => t.watched === false)).toBe(true);
  });

  it('GET /trackers/:id/estimate takes the weak trailing settings from the rules, defaults and per tracker', async () => {
    const store = new MemoryTrackerStore();
    const phone = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true },
      T0
    );
    await store.learnOwnReporter('tile', 'fake-own', phone.id, T0);
    const bag = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'fake-4', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false },
      T0
    );
    const put = (minutes: number, lat: number, by: string, rssi: number) =>
      store.insertFix(
        bag.id,
        {
          at: new Date(T0.getTime() + minutes * 60_000),
          latitude: lat,
          longitude: 0,
          accuracyMeters: 10,
          reportedBy: by,
          details: { advertised_rssi: rssi },
        },
        T0
      );
    await put(0, 0, 'fake-own', -60); // the owner beside it
    await put(10, 0.002, 'fake-own', -94); // walking away, about 220 m off
    await put(60, 0, 'fake-stranger', -70);
    await put(70, 0.0001, 'fake-stranger', -70);
    await put(80, -0.0001, 'fake-stranger', -70);

    const estimateWith = async (doc: unknown) => {
      const app = Fastify();
      await app.register(registerTrackerRoutes, { store, rules: { current: async () => parseRules(doc) } });
      return (await app.inject({ url: `/trackers/${bag.id}/estimate` })).json();
    };
    const entry = { match: { name: 'EXAMPLE bag' } };

    const on = await estimateWith({ trackers: [entry] });
    expect(on).toMatchObject({ basis: 'median', used: 4, skipped: 1 });
    expect(on.weak_fix_ids).toHaveLength(1);
    expect(on.skipped_fix_ids).toEqual(on.weak_fix_ids);

    for (const doc of [
      { trackers: [entry], defaults: { ignoreWeakOwnFixes: false } },
      { trackers: [{ ...entry, ignoreWeakOwnFixes: false }] },
      { trackers: [{ ...entry, weakRssi: -95 }] },
    ]) {
      const off = await estimateWith(doc);
      expect(off).toMatchObject({ used: 3, skipped: 0, weak_fix_ids: [] });
    }
  });
});

describe('a fix from history', () => {
  it('GET /trackers/:id/fixes says where each fix came from', async () => {
    const { app, store, bike } = await seeded();
    await store.recordHistory(
      bike.id,
      [{ at: new Date(T0.getTime() + 0.5 * HOUR), latitude: 0.0005, longitude: 0, accuracyMeters: 15, reportedBy: null, details: {} }],
      T0,
      T0
    );
    const { fixes } = (await app.inject({ url: `/trackers/${bike.id}/fixes` })).json();
    expect(fixes.map((f: { source: string; reporter_class: string }) => [f.source, f.reporter_class])).toEqual([
      ['poll', 'other'],
      ['poll', 'unknown'],
      ['history', 'unknown'],
      ['poll', 'other'],
    ]);
  });
});

describe('scheduling helpers', () => {
  it('derives the cron and the heartbeat threshold from pollMinutes', () => {
    expect(pollCron(5)).toBe('*/5 * * * *');
    expect(pollCron(120)).toBe('0 */2 * * *');
    expect(heartbeatThreshold(5)).toBe('30 minutes');
    expect(heartbeatThreshold(15)).toBe('90 minutes');
  });

  it('derives the history cron and its heartbeat threshold from historyHours', () => {
    expect(pollCron(6 * 60)).toBe('0 */6 * * *');
    expect(historyHeartbeatThreshold(6)).toBe('24 hours');
  });
});

describe('configured boot: the history task', () => {
  async function boot(historyHours?: number) {
    const dir = await mkdtemp(join(tmpdir(), 'trackers-boot-'));
    const rulesFile = join(dir, 'rules.json');
    await writeFile(rulesFile, JSON.stringify({ trackers: [{ match: { name: 'EXAMPLE bag' } }] }));
    const app = Fastify();
    const registered: string[] = [];
    const heartbeats: string[] = [];
    const scheduler: Scheduler = {
      register: (task) => void registered.push(task.name),
      list: () => [],
      trigger: async () => {},
      stop: () => {},
    };
    app.decorate('scheduler', scheduler);
    app.decorate('heartbeats', {
      register: async (reg: { name: string }) => void heartbeats.push(reg.name),
      beat: async () => {},
      list: async () => [],
    } as never);
    // Booting never queries; a throwing stand-in proves it.
    app.decorate('sql', new Proxy(() => {}, { apply: () => { throw new Error('no database in this test'); } }) as never);
    await app.register(trackersPlugin, {
      trackersConfig: {
        tileEmail: 'fake-account',
        tilePassword: 'fake-password',
        rulesFile,
        ...(historyHours === undefined ? {} : { historyHours }),
      },
    });
    await app.ready();
    await app.close();
    await rm(dir, { recursive: true, force: true });
    return { registered, heartbeats };
  }

  it('is scheduled by default, with its own heartbeat beside the poll', async () => {
    const { registered, heartbeats } = await boot();
    expect(registered).toEqual([TRACKERS_POLL, TRACKERS_HISTORY]);
    expect(heartbeats).toEqual([TRACKERS_POLL, TRACKERS_HISTORY]);
  });

  it('TRACKERS_HISTORY_HOURS=0 schedules no history task and registers no history heartbeat', async () => {
    const { registered, heartbeats } = await boot(0);
    expect(registered).toEqual([TRACKERS_POLL]);
    expect(heartbeats).toEqual([TRACKERS_POLL]);
  });
});

describe('unconfigured boot', () => {
  it('registers the routes, schedules nothing, and says so in one log line', async () => {
    const lines: Array<{ msg: string }> = [];
    const app = Fastify({
      logger: { level: 'info', stream: { write: (s: string) => void lines.push(JSON.parse(s)) } },
    });
    const registered: string[] = [];
    const scheduler: Scheduler = {
      register: (task) => void registered.push(task.name),
      list: () => [],
      trigger: async () => {},
      stop: () => {},
    };
    app.decorate('scheduler', scheduler);
    // The unconfigured path never queries; a throwing stand-in proves it.
    app.decorate('sql', new Proxy(() => {}, { apply: () => { throw new Error('no database in this test'); } }) as never);

    await app.register(trackersPlugin, { trackersConfig: { rulesFile: '/nonexistent/rules.json' } });
    await app.ready();

    expect(registered).toEqual([]);
    expect(app.hasRoute({ method: 'GET', url: '/trackers' })).toBe(true);
    expect(app.hasRoute({ method: 'GET', url: '/trackers/:id/fixes' })).toBe(true);
    expect(app.hasRoute({ method: 'GET', url: '/trackers/conditions' })).toBe(true);
    expect(app.hasRoute({ method: 'GET', url: '/trackers/:id/estimate' })).toBe(true);
    const own = lines.filter((l) => l.msg.startsWith('Trackers'));
    expect(own).toHaveLength(1);
    expect(own[0]!.msg).toContain('no provider configured');
    await app.close();
  });
});

describe('GET /trackers/motion', () => {
  // Synthetic coordinates, offsets in meters north of a point in open ocean.
  const BASE = { latitude: 10, longitude: 20 };
  const north = (m: number) => BASE.latitude + m / 111_195;
  const NOW = new Date('2026-03-01T12:00:00Z');
  const MIN = 60_000;

  async function motionApp(doc: unknown = null) {
    const store = new MemoryTrackerStore();
    const car = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'fake-car', name: 'EXAMPLE car', kind: 'TILE', isReporter: false }, NOW);
    const bag = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'fake-bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false }, NOW);
    await store.upsertTracker({ provider: 'tile', providerTrackerId: 'fake-keys', name: 'EXAMPLE keys', kind: 'TILE', isReporter: false }, NOW);
    const put = (id: string, minutesAgo: number, m: number) =>
      store.insertFix(
        id,
        { at: new Date(NOW.getTime() - minutesAgo * MIN), latitude: north(m), longitude: BASE.longitude, accuracyMeters: 10, reportedBy: 'fake-stranger', details: {} },
        NOW
      );
    // The car drives north at 15 m/s, a fix every 3 minutes.
    for (const k of [0, 1, 2, 3, 4]) await put(car.id, 12 - k * 3, k * 2700);
    // The bag sits still, its fixes 120 m apart at most; one fix is older than an hour.
    for (const [ago, m] of [[50, 0], [40, 60], [30, -60], [12, 55], [7, -55], [2, 0], [90, 5000]] as const) await put(bag.id, ago, m);
    const app = Fastify();
    await app.register(registerTrackerRoutes, {
      store,
      now: () => NOW,
      ...(doc ? { rules: { current: async () => parseRules(doc) } } : {}),
    });
    return { app, car, bag };
  }

  it('answers every tracker with a fix in the last hour, in one call', async () => {
    const { app, car, bag } = await motionApp();
    const body = (await app.inject({ method: 'GET', url: '/trackers/motion' })).json();
    expect(body.window_minutes).toBe(60);
    expect(body.trackers.map((t: { tracker_id: string }) => t.tracker_id).sort()).toEqual([car.id, bag.id].sort());
    const c = body.trackers.find((t: { tracker_id: string }) => t.tracker_id === car.id);
    expect(c.moving).toBe(true);
    expect(c.speed_source).toBe('fixes');
    expect(c.speed_mps).toBeCloseTo(15, 0);
    expect(c.heading_degrees).toBeCloseTo(0, 0);
    expect(c.trail).toHaveLength(5);
    expect(c.trail[0]).toMatchObject({ reporter_class: 'other' });
    expect(new Date(c.trail[0].fix_at).getTime()).toBeLessThan(new Date(c.trail[4].fix_at).getTime());
    const b = body.trackers.find((t: { tracker_id: string }) => t.tracker_id === bag.id);
    expect(b).toMatchObject({ moving: false, speed_mps: null, heading_degrees: null, trail: [] });
    expect(new Date(b.newest_fix_at).getTime()).toBe(NOW.getTime() - 2 * MIN);
  });

  it('reads the ceiling from the rules: a tight ceiling turns the bag scatter into movement', async () => {
    const doc = { trackers: [{ match: { name: 'EXAMPLE bag' }, ceilingMeters: 20 }] };
    const { app, bag } = await motionApp(doc);
    const body = (await app.inject({ method: 'GET', url: '/trackers/motion' })).json();
    const b = body.trackers.find((t: { tracker_id: string }) => t.tracker_id === bag.id);
    expect(b.moving).toBe(true);
  });
});
