/**
 * Tile provider tests, against fixtures in `fixtures/tile/`.
 *
 * The shapes come from the open-source `pytile` client (2024.12.0) and were
 * confirmed against a live account on 2026-12-06; `tile-detail-live-shape.json`
 * carries the full key set seen there. Every id, name, coordinate and key in
 * the fixtures is invented.
 */

import { describe, expect, it } from 'bun:test';
import type { FastifyBaseLogger } from 'fastify';
import { TrackerProviderError } from '../types.js';
import {
  TILE_APP_ID,
  TileProvider,
  TILE_STATE_DETAIL_KEYS,
  TILE_TRACKER_DETAIL_KEYS,
  mapHistory,
  mapTile,
  normalizeTimestamp,
  pathLabel,
  TILE_HISTORY_WINDOW_MS,
  type ClientIdStore,
  type FetchLike,
  type TileProviderConfig,
} from './tile.js';
import registerClient from './fixtures/tile/register-client.json';
import openSession from './fixtures/tile/open-session.json';
import tileStates from './fixtures/tile/tile-states.json';
import detailBike from './fixtures/tile/tile-detail-bike.json';
import detailKeys from './fixtures/tile/tile-detail-keys-seconds.json';
import detailNoState from './fixtures/tile/tile-detail-no-state.json';
import detailLive from './fixtures/tile/tile-detail-live-shape.json';
import locationHistory from './fixtures/tile/location-history.json';

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => log,
  level: 'silent',
} as unknown as FastifyBaseLogger;

const BASE = 'https://tile.test/api/v1';
const ID1 = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';
const ID3 = '00000000-0000-4000-8000-000000000003';

type Reply = { status: number; body?: unknown; cookie?: string };
type Route = Reply | ((path: string) => Reply);

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
}

/** A fake vendor: `routes` maps "METHOD path" to a reply (or a queue of them). */
function fakeVendor(routes: Record<string, Route | Route[]>) {
  const calls: Call[] = [];
  const queues = new Map<string, Route[]>();
  for (const [k, v] of Object.entries(routes)) queues.set(k, Array.isArray(v) ? [...v] : [v]);

  const fetchImpl: FetchLike = async (url, init) => {
    const path = url.slice(BASE.length + 1);
    const method = init?.method ?? 'GET';
    const bare = path.split('?', 1)[0]!;
    const key = `${method} ${bare.startsWith('clients/') ? bare.replace(/^clients\/[^/]+/, 'clients/:id') : bare}`;
    calls.push({
      method,
      path,
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const queue = queues.get(key);
    if (!queue || queue.length === 0) return new Response('not routed', { status: 404 });
    const route = queue.length > 1 ? queue.shift()! : queue[0]!;
    const reply = typeof route === 'function' ? route(path) : route;
    const headers = new Headers({ 'content-type': 'application/json' });
    if (reply.cookie) headers.append('set-cookie', reply.cookie);
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), {
      status: reply.status,
      headers,
    });
  };
  return { fetchImpl, calls };
}

class MemoryClientIds implements ClientIdStore {
  ids = new Map<string, string>();
  mints = 0;
  async ensureClientId(provider: string, mint: () => string): Promise<string> {
    if (!this.ids.has(provider)) {
      this.mints++;
      this.ids.set(provider, mint());
    }
    return this.ids.get(provider)!;
  }
}

const happyRoutes = () => ({
  'PUT clients/:id': { status: 200, body: registerClient },
  'POST clients/:id/sessions': { status: 200, body: openSession, cookie: 'SESSION=fake-session-token; Path=/; HttpOnly' },
  'GET tiles/tile_states': { status: 200, body: tileStates },
  [`GET tiles/${ID1}`]: { status: 200, body: detailBike },
  [`GET tiles/${ID2}`]: { status: 200, body: detailKeys },
  [`GET tiles/${ID3}`]: { status: 200, body: detailNoState },
});

function provider(
  fetchImpl: FetchLike,
  clientIds = new MemoryClientIds(),
  now = () => new Date('2026-01-01T00:00:00Z'),
  extra: Partial<TileProviderConfig> = {}
) {
  return new TileProvider(
    { email: 'fake-account', password: 'fake-password', baseUrl: BASE, historyDelayMs: 0, ...extra },
    clientIds,
    log,
    fetchImpl,
    now
  );
}

describe('normalizeTimestamp', () => {
  it('reads values below 1e12 as epoch seconds and the rest as milliseconds', () => {
    expect(normalizeTimestamp(1767222000)!.toISOString()).toBe('2025-12-31T23:00:00.000Z');
    expect(normalizeTimestamp(1767222000000)!.toISOString()).toBe('2025-12-31T23:00:00.000Z');
  });

  it('rejects junk', () => {
    expect(normalizeTimestamp(null)).toBeNull();
    expect(normalizeTimestamp('nope')).toBeNull();
    expect(normalizeTimestamp(-1)).toBeNull();
  });
});

describe('TileProvider.listTrackers — fixtures', () => {
  it('parses every fixture onto the provider seam', async () => {
    const { fetchImpl } = fakeVendor(happyRoutes());
    const trackers = await provider(fetchImpl).listTrackers();

    expect(trackers).toHaveLength(3);
    const [bike, keys, wallet] = trackers;
    expect(bike).toMatchObject({
      providerTrackerId: ID1,
      name: 'EXAMPLE bike',
      kind: 'TILE',
      lastFix: { latitude: 0.0012, longitude: 0.0021, accuracyMeters: 35 },
    });
    expect(bike!.lastFix!.at.toISOString()).toBe('2025-12-31T23:00:00.000Z');
    // Only allowlisted keys reach details; is_lost and ring_state are not on the list.
    expect(bike!.lastFix!.details).toEqual({ altitude: 0, lost_timestamp: -1 });
    // This fixture's state has no client_uuid: the reporter is unknown, never guessed.
    expect(bike!.lastFix!.reportedBy).toBeNull();

    // Seconds and milliseconds normalize to the same instant.
    expect(keys!.lastFix!.at.toISOString()).toBe('2025-12-31T23:00:00.000Z');
    expect(keys!.lastFix!.accuracyMeters).toBeNull();

    // No state from the vendor → no fix, never a guess.
    expect(wallet!.lastFix).toBeNull();
  });

  it('registers the client, opens a session, then sends the cookie and app headers', async () => {
    const { fetchImpl, calls } = fakeVendor(happyRoutes());
    const ids = new MemoryClientIds();
    await provider(fetchImpl, ids).listTrackers();

    expect(calls.map((c) => `${c.method} ${c.path.split('/')[0]}`).slice(0, 3)).toEqual([
      'PUT clients',
      'POST clients',
      'GET tiles',
    ]);
    const clientId = ids.ids.get('tile')!;
    expect(calls[0]!.path).toBe(`clients/${clientId}`);
    expect(calls[0]!.body).toContain(`app_id=${TILE_APP_ID}`);
    expect(calls[1]!.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(calls[2]!.headers.tile_client_uuid).toBe(clientId);
    expect(calls[2]!.headers.Cookie).toBe('SESSION=fake-session-token');
  });

  it('keeps one stable client id: stored once, reused on the next boot', async () => {
    const ids = new MemoryClientIds();
    await provider(fakeVendor(happyRoutes()).fetchImpl, ids).listTrackers();
    const first = ids.ids.get('tile');
    await provider(fakeVendor(happyRoutes()).fetchImpl, ids).listTrackers();
    expect(ids.mints).toBe(1);
    expect(ids.ids.get('tile')).toBe(first!);
  });

  it('reuses the session across polls and renews it on expiry', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const { fetchImpl, calls } = fakeVendor(happyRoutes());
    const p = provider(fetchImpl, new MemoryClientIds(), () => now);
    await p.listTrackers();
    await p.listTrackers();
    expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(1);

    now = new Date('2026-03-01T00:00:00Z'); // past session_expiration_timestamp
    await p.listTrackers();
    expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(2);
    // The client is registered once per process, not per session.
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('skips a tracker whose detail answers 412, as pytile does', async () => {
    const { fetchImpl } = fakeVendor({ ...happyRoutes(), [`GET tiles/${ID3}`]: { status: 412 } });
    const trackers = await provider(fetchImpl).listTrackers();
    expect(trackers.map((t) => t.providerTrackerId)).toEqual([ID1, ID2]);
  });
});

describe('TileProvider — failures', () => {
  async function failure(p: Promise<unknown>): Promise<TrackerProviderError> {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(TrackerProviderError);
      return err as TrackerProviderError;
    }
    throw new Error('expected a TrackerProviderError');
  }

  it('re-logs in once on a rejected session, and succeeds if the new session works', async () => {
    const { fetchImpl, calls } = fakeVendor({
      ...happyRoutes(),
      'GET tiles/tile_states': [{ status: 401 }, { status: 200, body: tileStates }],
    });
    const trackers = await provider(fetchImpl).listTrackers();
    expect(trackers).toHaveLength(3);
    expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(2);
  });

  it('re-logs in once on a rejected session, then raises unauthenticated', async () => {
    const { fetchImpl, calls } = fakeVendor({ ...happyRoutes(), 'GET tiles/tile_states': { status: 401 } });
    const err = await failure(provider(fetchImpl).listTrackers());
    expect(err.kind).toBe('unauthenticated');
    expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(2);
    expect(calls.filter((c) => c.path === 'tiles/tile_states')).toHaveLength(2);
  });

  it('raises unauthenticated when the login itself is rejected', async () => {
    const { fetchImpl } = fakeVendor({ ...happyRoutes(), 'POST clients/:id/sessions': { status: 401 } });
    expect((await failure(provider(fetchImpl).listTrackers())).kind).toBe('unauthenticated');
  });

  it('raises contract when the list no longer has the expected shape', async () => {
    const { fetchImpl } = fakeVendor({
      ...happyRoutes(),
      'GET tiles/tile_states': { status: 200, body: { result: { tiles: [] } } },
    });
    expect((await failure(provider(fetchImpl).listTrackers())).kind).toBe('contract');
  });

  it('raises contract when a fix has lost its coordinates', async () => {
    const changed = structuredClone(detailBike) as { result: { last_tile_state: Record<string, unknown> } };
    delete changed.result.last_tile_state.latitude;
    const { fetchImpl } = fakeVendor({ ...happyRoutes(), [`GET tiles/${ID1}`]: { status: 200, body: changed } });
    expect((await failure(provider(fetchImpl).listTrackers())).kind).toBe('contract');
  });

  it('raises contract when a body is not JSON or the endpoint moved', async () => {
    const notJson: FetchLike = async (url, init) => {
      if (url.endsWith('tile_states')) return new Response('<html>', { status: 200 });
      return fakeVendor(happyRoutes()).fetchImpl(url, init);
    };
    expect((await failure(provider(notJson).listTrackers())).kind).toBe('contract');

    const { fetchImpl } = fakeVendor({ ...happyRoutes(), 'GET tiles/tile_states': { status: 404 } });
    expect((await failure(provider(fetchImpl).listTrackers())).kind).toBe('contract');
  });

  it('raises unavailable on 5xx, rate limit and network errors', async () => {
    for (const status of [500, 503, 429]) {
      const { fetchImpl } = fakeVendor({ ...happyRoutes(), 'GET tiles/tile_states': { status } });
      expect((await failure(provider(fetchImpl).listTrackers())).kind).toBe('unavailable');
    }
    const down: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
    expect((await failure(provider(down).listTrackers())).kind).toBe('unavailable');
  });

  it('fails the whole listing when one detail call fails, rather than dropping a tracker', async () => {
    const { fetchImpl } = fakeVendor({ ...happyRoutes(), [`GET tiles/${ID2}`]: { status: 502 } });
    expect((await failure(provider(fetchImpl).listTrackers())).kind).toBe('unavailable');
  });
});

describe('TileProvider — the live detail shape', () => {
  const ID4 = '00000000-0000-4000-8000-000000000004';

  async function liveBackpack(body: unknown = detailLive) {
    const { fetchImpl } = fakeVendor({
      ...happyRoutes(),
      'GET tiles/tile_states': { status: 200, body: { ...tileStates, result: [{ tile_id: ID4 }] } },
      [`GET tiles/${ID4}`]: { status: 200, body },
    });
    const [backpack] = await provider(fetchImpl).listTrackers();
    return backpack!;
  }

  it('maps the full live key set onto the seam', async () => {
    const backpack = await liveBackpack();
    expect(backpack).toMatchObject({
      providerTrackerId: ID4,
      name: 'EXAMPLE backpack',
      kind: 'TILE',
      isReporter: false,
      lastFix: { latitude: 0.0004, longitude: -0.0006, accuracyMeters: 25 },
    });
    expect(backpack.lastFix!.at.toISOString()).toBe('2025-12-31T23:00:00.000Z');
    // The seam carries named fields only: no payload rides along.
    expect(Object.keys(backpack).sort()).toEqual(['isReporter', 'kind', 'lastFix', 'name', 'providerTrackerId']);
    expect(Object.keys(backpack.lastFix!).sort()).toEqual(
      ['accuracyMeters', 'at', 'details', 'latitude', 'longitude', 'reportedBy']
    );
  });

  it('builds details from exactly the allowlist: flat, battery_status from the tracker', async () => {
    const details = (await liveBackpack()).lastFix!.details;
    expect(Object.keys(details).sort()).toEqual(
      [...TILE_STATE_DETAIL_KEYS, ...TILE_TRACKER_DETAIL_KEYS].sort()
    );
    expect(details).toMatchObject({
      owned: true,
      connection_state: 'DISCONNECTED',
      raw_h_accuracy: 25,
      client_rssi: -70,
      last_owner_update: 1767222000000,
      battery_status: 'NONE',
    });
  });

  it('drops a secret and a key outside the allowlist, at the top and in the state', async () => {
    const body = structuredClone(detailLive) as {
      result: Record<string, unknown> & { last_tile_state: Record<string, unknown> };
    };
    body.result.unlisted_vendor_field = 'EXAMPLE-NEW-FIELD';
    body.result.last_tile_state.unlisted_state_field = 'EXAMPLE-NEW-STATE-FIELD';
    body.result.last_tile_state.auth_key = 'FAKE-NESTED-AUTH-KEY';
    expect(body.result.auth_key).toBe('FAKE-AUTH-KEY-NOT-A-SECRET-0000');

    const fix = (await liveBackpack(body)).lastFix!;
    const stored = JSON.stringify(fix);
    for (const leaked of [
      'auth_key',
      'FAKE-AUTH-KEY',
      'FAKE-NESTED-AUTH-KEY',
      'unlisted_vendor_field',
      'EXAMPLE-NEW-FIELD',
      'unlisted_state_field',
      'owner_user_uuid',
      'serial_number',
      'EXAMPLE-SERIAL',
      'image_url',
      'thumbnail_image',
      'example.invalid',
    ]) {
      expect(stored).not.toContain(leaked);
    }
  });

  it('leaves out an allowlisted key the vendor sent as null or omitted', () => {
    const body = structuredClone(detailLive) as {
      result: Record<string, unknown> & { last_tile_state: Record<string, unknown> };
    };
    body.result.last_tile_state.connection_state = null;
    delete body.result.last_tile_state.speed;
    body.result.battery_status = null;
    const details = mapTile(body, ID4).lastFix!.details;
    expect('connection_state' in details).toBe(false);
    expect('speed' in details).toBe(false);
    expect('battery_status' in details).toBe(false);
    expect(details.owned).toBe(true);
  });

  it('sets reportedBy from the last state\'s client_uuid', async () => {
    const fix = (await liveBackpack()).lastFix!;
    expect(fix.reportedBy).toBe(detailLive.result.last_tile_state.client_uuid);
    // It is a first-class field, not a details key.
    expect('client_uuid' in fix.details).toBe(false);
  });

  it('sets reportedBy to null when the vendor omits client_uuid or sends no usable value', () => {
    for (const value of [undefined, null, '', 42]) {
      const body = structuredClone(detailLive) as { result: { last_tile_state: Record<string, unknown> } };
      if (value === undefined) delete body.result.last_tile_state.client_uuid;
      else body.result.last_tile_state.client_uuid = value;
      expect(mapTile(body, ID4).lastFix!.reportedBy).toBeNull();
    }
  });

  it('marks a tracker of kind PHONE as a reporting device, and a tag as not one', () => {
    const phone = structuredClone(detailLive) as { result: Record<string, unknown> };
    phone.result.tile_type = 'PHONE';
    expect(mapTile(phone, ID4).isReporter).toBe(true);
    expect(mapTile(detailLive, ID4).isReporter).toBe(false);
    const noKind = structuredClone(detailLive) as { result: Record<string, unknown> };
    delete noKind.result.tile_type;
    expect(mapTile(noKind, ID4).isReporter).toBe(false);
  });

  it('leaves the vendor payload it was given untouched', async () => {
    await liveBackpack();
    expect(detailLive.result.auth_key).toBe('FAKE-AUTH-KEY-NOT-A-SECRET-0000');
  });
});

describe('TileProvider.listHistory', () => {
  const ID5 = '00000000-0000-4000-8000-000000000005';
  const HISTORY = `GET tiles/location/history/${ID5}`;
  const FROM = new Date('2025-12-31T00:00:00Z');
  const TO = new Date('2026-01-01T00:00:00Z');

  /** The query of each history request, as numbers. */
  const windows = (calls: Call[]) =>
    calls
      .filter((c) => c.path.startsWith('tiles/location/history/'))
      .map((c) => {
        const q = new URLSearchParams(c.path.split('?')[1]);
        return { aggregation: q.get('aggregation'), start: Number(q.get('start_ts')), end: Number(q.get('end_ts')) };
      });

  async function failure(p: Promise<unknown>): Promise<TrackerProviderError> {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(TrackerProviderError);
      return err as TrackerProviderError;
    }
    throw new Error('expected a TrackerProviderError');
  }

  it('maps the measured shape to fixes with accuracy, no reporter and empty details', () => {
    const fixes = mapHistory(locationHistory, ID5);
    expect(fixes).toHaveLength(5);
    expect(fixes[0]).toEqual({
      at: new Date('2025-12-31T23:00:00.000Z'),
      latitude: 0.0003,
      longitude: -0.0002,
      accuracyMeters: 12.5,
      reportedBy: null,
      details: {},
    });
    expect(JSON.stringify(fixes)).not.toContain('raw_precision');
    expect(JSON.stringify(fixes)).not.toContain(ID5);
  });

  it('comes out sorted and distinct, keeping the most precise of a repeated time', async () => {
    const { fetchImpl } = fakeVendor({ ...happyRoutes(), [HISTORY]: { status: 200, body: locationHistory } });
    const fixes = await provider(fetchImpl).listHistory(ID5, new Date('2025-12-31T20:00:00Z'), TO);
    expect(fixes.map((f) => [f.at.toISOString(), f.accuracyMeters])).toEqual([
      ['2025-12-31T21:00:00.000Z', 40],
      ['2025-12-31T22:00:00.000Z', 20],
      ['2025-12-31T23:00:00.000Z', 12.5],
    ]);
    expect(fixes.every((f) => f.reportedBy === null)).toBe(true);
  });

  it('asks on the same session and headers, with aggregation=False and epoch-ms bounds, in windows of 3 days', async () => {
    const { fetchImpl, calls } = fakeVendor({
      ...happyRoutes(),
      [HISTORY]: { status: 200, body: { ...locationHistory, result: { complete_history: 'Y', location_updates: [] } } },
    });
    const p = provider(fetchImpl);
    await p.listTrackers();
    const from = new Date(TO.getTime() - 7 * 24 * 3_600_000);
    await p.listHistory(ID5, from, TO);
    expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(1);
    const history = calls.filter((c) => c.path.startsWith('tiles/location/history/'));
    expect(history[0]!.path.split('?')[0]).toBe(`tiles/location/history/${ID5}`);
    expect(history[0]!.headers.Cookie).toBe('SESSION=fake-session-token');
    expect(history[0]!.headers.tile_app_id).toBe(TILE_APP_ID);
    const w = windows(calls);
    expect(w.map((x) => x.aggregation)).toEqual(['False', 'False', 'False']);
    expect(w.map((x) => x.end - x.start)).toEqual([TILE_HISTORY_WINDOW_MS, TILE_HISTORY_WINDOW_MS, 24 * 3_600_000]);
    expect(w[0]!.start).toBe(from.getTime());
    expect(w[1]!.start).toBe(w[0]!.end);
    expect(w[2]!.end).toBe(TO.getTime());
  });

  it('halves a window that comes back at the cap and asks again, so no fix is lost', async () => {
    // A vendor holding one fix every hour, answering at most 4 per request
    // and dropping the oldest past that, as measured.
    const hourly = (path: string): Reply => {
      const q = new URLSearchParams(path.split('?')[1]);
      const start = Number(q.get('start_ts'));
      const end = Number(q.get('end_ts'));
      const all = [];
      for (let t = Math.ceil(start / 3_600_000) * 3_600_000; t <= end; t += 3_600_000) {
        all.push({ latitude: 0, longitude: 0, location_timestamp: t, precision: 10, raw_precision: 8, tile_uuid: ID5 });
      }
      const kept = all.slice(-4).reverse(); // newest kept, and not in order
      return { status: 200, body: { result: { complete_history: 'Y', location_updates: kept }, result_code: 0 } };
    };
    const { fetchImpl, calls } = fakeVendor({ ...happyRoutes(), [HISTORY]: hourly });
    const from = new Date('2025-12-31T14:00:00Z');
    const fixes = await provider(fetchImpl, undefined, undefined, { historyCap: 4 }).listHistory(ID5, from, TO);
    // Every hour from 14:00 to 00:00, inclusive: 11 fixes, none lost.
    expect(fixes.map((f) => f.at.toISOString())).toEqual(
      Array.from({ length: 11 }, (_, i) => new Date(from.getTime() + i * 3_600_000).toISOString())
    );
    const w = windows(calls);
    expect(w[0]!.end - w[0]!.start).toBe(10 * 3_600_000);
    expect(w[1]!.end - w[1]!.start).toBe(5 * 3_600_000); // the capped window, halved
    expect(w.length).toBeGreaterThan(2);
  });

  it('spaces its requests by historyDelayMs, through an injectable sleep', async () => {
    const waits: number[] = [];
    const { fetchImpl } = fakeVendor({
      ...happyRoutes(),
      [HISTORY]: { status: 200, body: { result: { complete_history: 'Y', location_updates: [] } } },
    });
    const p = provider(fetchImpl, undefined, undefined, {
      historyDelayMs: 1000,
      sleep: async (ms) => void waits.push(ms),
    });
    await p.listHistory(ID5, new Date(TO.getTime() - 7 * 24 * 3_600_000), TO);
    expect(waits).toHaveLength(2);
    expect(waits.every((ms) => ms > 0 && ms <= 1000)).toBe(true);
  });

  it('raises contract on a changed shape, and on an entry for another tracker', async () => {
    for (const body of [
      { result: { complete_history: 'Y' } },
      { result: { location_updates: [{ latitude: 0, longitude: 0, precision: 5 }] } },
      { result: { location_updates: [{ latitude: 'x', longitude: 0, location_timestamp: 1767222000000 }] } },
      { result: { location_updates: [{ ...locationHistory.result.location_updates[0], tile_uuid: ID1 }] } },
    ]) {
      const { fetchImpl } = fakeVendor({ ...happyRoutes(), [HISTORY]: { status: 200, body } });
      expect((await failure(provider(fetchImpl).listHistory(ID5, FROM, TO))).kind).toBe('contract');
    }
  });

  it('raises unavailable, without logging in again, when the account lacks the feature', async () => {
    for (const status of [402, 403]) {
      const { fetchImpl, calls } = fakeVendor({ ...happyRoutes(), [HISTORY]: { status } });
      const err = await failure(provider(fetchImpl).listHistory(ID5, FROM, TO));
      expect(err.kind).toBe('unavailable');
      expect(err.message).toContain('not available to this account');
      expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(1);
    }
  });

  it('logs in once more on a rejected session', async () => {
    const { fetchImpl, calls } = fakeVendor({
      ...happyRoutes(),
      [HISTORY]: [{ status: 401 }, { status: 200, body: locationHistory }],
    });
    expect(await provider(fetchImpl).listHistory(ID5, FROM, TO)).toHaveLength(3);
    expect(calls.filter((c) => c.path.endsWith('/sessions'))).toHaveLength(2);
  });

  it('never puts the tracker id in an error message or its path label', async () => {
    const cases: Array<[string, FetchLike]> = [
      ['5xx', fakeVendor({ ...happyRoutes(), [HISTORY]: { status: 503 } }).fetchImpl],
      ['4xx', fakeVendor({ ...happyRoutes(), [HISTORY]: { status: 404 } }).fetchImpl],
      ['403', fakeVendor({ ...happyRoutes(), [HISTORY]: { status: 403 } }).fetchImpl],
      ['not json', async (url, init) =>
        url.includes('/location/history/') ? new Response('<html>', { status: 200 }) : fakeVendor(happyRoutes()).fetchImpl(url, init)],
      // A transport error whose message carries the URL, as some runtimes do.
      ['network', async (url, init) => {
        if (url.includes('/location/history/')) throw new TypeError(`fetch failed: ${url} (${decodeURIComponent(url)})`);
        return fakeVendor(happyRoutes()).fetchImpl(url, init);
      }],
    ];
    for (const [what, fetchImpl] of cases) {
      const err = await failure(provider(fetchImpl).listHistory(ID5, FROM, TO));
      expect(`${what}: ${err.message}`).not.toContain(ID5);
      expect(err.message).toContain('tiles/location/history/:id');
    }
  });

  it('the path label masks the id on every path, the history id included, and drops the query', () => {
    expect(pathLabel(`tiles/location/history/${ID5}?aggregation=False&start_ts=1&end_ts=2`)).toBe(
      'tiles/location/history/:id'
    );
    expect(pathLabel(`tiles/location/history/${ID5}`)).not.toContain(ID5);
    expect(pathLabel(`tiles/${ID1}`)).toBe('tiles/:id');
    expect(pathLabel(`clients/${ID1}/sessions`)).toBe('clients/:id/sessions');
    expect(pathLabel('tiles/tile_states')).toBe('tiles/tile_states');
  });
});
