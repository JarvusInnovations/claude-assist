/**
 * The first provider: the Tile cloud API, spoken directly with native fetch.
 *
 * The API is UNOFFICIAL AND UNDOCUMENTED. The request and response shapes here
 * are derived from the open-source `pytile` client (2024.12.0). The client was
 * run unchanged against a live account on 2026-12-06 and matched; the key set
 * of `fixtures/tile/tile-detail-live-shape.json` is recorded from that run,
 * with every value invented. A change on the vendor's side
 * surfaces as a `contract` or `unauthenticated` error, which fails the poll and
 * lets the heartbeat go stale. It never surfaces as "the tracker went quiet".
 *
 * The calls, as pytile makes them (all under API_BASE, form-encoded bodies,
 * application headers on every request, the session carried as a cookie):
 *
 *   PUT  clients/{client_uuid}           app_id, app_version, locale
 *   POST clients/{client_uuid}/sessions  email, password
 *                                        → result.session_expiration_timestamp
 *   GET  tiles/tile_states               → result[].tile_id
 *   GET  tiles/{tile_id}                 → result.{tile_uuid, name, tile_type,
 *                                           last_tile_state.{latitude, longitude,
 *                                           h_accuracy, timestamp, ...}}
 *
 * "List trackers with state" is therefore one list call plus one detail call
 * per tracker, issued one at a time. A detail call answering 412 is a tracker
 * with no detail (pytile skips these, and so do we). Any other failure on a
 * detail call fails the whole listing: dropping one tracker would make the
 * poller mark it missing, which is a fact the vendor did not give us.
 *
 * The vendor payload never leaves this file. A fix carries `reportedBy` (the
 * last state's `client_uuid`) and `details`, built from the explicit allowlist
 * below; every other key, `auth_key`, `owner_user_uuid`, `serial_number` and
 * the image links included, is dropped. The vendor's lost and battery fields
 * ride along in `details` and are never read by a rule.
 */

import type { FastifyBaseLogger } from 'fastify';
import { randomUUID } from 'node:crypto';
import {
  TrackerProviderError,
  type ProviderFix,
  type ProviderTracker,
  type TrackerProvider,
} from '../types.js';

export const TILE_PROVIDER_ID = 'tile';

/** The vendor's `tile_type` for one of the owner's phones (a reporting device). */
export const TILE_REPORTER_KIND = 'PHONE';

export const TILE_API_BASE = 'https://production.tile-api.com/api/v1';

/**
 * Application headers the long-lived open-source client sends (pytile
 * 2024.12.0, `pytile/api.py`). The vendor keys its client behaviour on these.
 */
export const TILE_APP_ID = 'ios-tile-production';
export const TILE_APP_VERSION = '2.89.1.4774';
export const TILE_API_VERSION = '1.0';
export const TILE_USER_AGENT = 'Tile/4774 CFNetwork/1312 Darwin/21.0.0';

const DEFAULT_TIMEOUT_MS = 10_000;

/** Injection seam for tests: mock at the client boundary, never the logic. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Where the one stable client id per instance lives (trackers.provider_state). */
export interface ClientIdStore {
  /** Return the stored id for `provider`, storing `mint()` first if there is none. */
  ensureClientId(provider: string, mint: () => string): Promise<string>;
}

export interface TileProviderConfig {
  email: string;
  password: string;
  locale?: string;
  timeoutMs?: number;
  /** Override for tests only. */
  baseUrl?: string;
}

/**
 * Normalize a vendor timestamp. The vendor has mixed epoch seconds and
 * milliseconds; a value below 1e12 is read as seconds.
 */
export function normalizeTimestamp(value: unknown): Date | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n);
}

interface Session {
  expiresAt: Date | null;
}

export class TileProvider implements TrackerProvider {
  readonly id = TILE_PROVIDER_ID;

  private clientId: string | null = null;
  private clientRegistered = false;
  private session: Session | null = null;
  private loginPromise: Promise<Session> | null = null;
  /** Cookies the vendor set, sent back on every request (pytile's cookie jar). */
  private cookies = new Map<string, string>();

  constructor(
    private readonly config: TileProviderConfig,
    private readonly clientIds: ClientIdStore,
    private readonly log: FastifyBaseLogger,
    private readonly fetchImpl: FetchLike = (url, init) => globalThis.fetch(url, init),
    private readonly now: () => Date = () => new Date()
  ) {}

  async listTrackers(): Promise<ProviderTracker[]> {
    return this.withSession(async () => {
      const states = await this.request('GET', 'tiles/tile_states');
      const list = readResult(states, 'tiles/tile_states');
      if (!Array.isArray(list)) {
        throw contract('tiles/tile_states: result is not a list');
      }
      const ids: string[] = [];
      for (const entry of list) {
        const id = readObject(entry)?.tile_id;
        if (typeof id !== 'string' || !id) {
          throw contract('tiles/tile_states: an entry has no tile_id');
        }
        ids.push(id);
      }

      const out: ProviderTracker[] = [];
      for (const id of ids) {
        const detail = await this.request('GET', `tiles/${encodeURIComponent(id)}`, undefined, {
          skipStatus: 412,
        });
        if (detail === SKIPPED) {
          this.log.debug({ tile: id }, 'Trackers: tile has no detail (HTTP 412), skipped');
          continue;
        }
        out.push(mapTile(detail, id));
      }
      return out;
    });
  }

  // ── session ─────────────────────────────────────────────────────────────

  /**
   * Run `fn` with a live session. The session is renewed on expiry, and on the
   * first `unauthenticated` answer it is dropped and opened once more. A second
   * consecutive rejection is a real failure.
   */
  private async withSession<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureSession();
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof TrackerProviderError) || err.kind !== 'unauthenticated') throw err;
      this.log.info('Trackers: vendor rejected the session, logging in once more');
      this.session = null;
      this.cookies.clear();
      await this.ensureSession();
      return fn();
    }
  }

  private async ensureSession(): Promise<void> {
    const current = this.session;
    if (current && (current.expiresAt === null || current.expiresAt > this.now())) return;
    this.session = null;
    this.loginPromise ??= this.login().finally(() => {
      this.loginPromise = null;
    });
    this.session = await this.loginPromise;
  }

  private async login(): Promise<Session> {
    const clientId = await this.ensureClientId();

    if (!this.clientRegistered) {
      await this.request('PUT', `clients/${clientId}`, {
        app_id: TILE_APP_ID,
        app_version: TILE_APP_VERSION,
        locale: this.config.locale ?? 'en-US',
      });
      this.clientRegistered = true;
    }

    const body = await this.request('POST', `clients/${clientId}/sessions`, {
      email: this.config.email,
      password: this.config.password,
    });
    const result = readObject(readResult(body, 'sessions'));
    if (!result) throw contract('sessions: result is not an object');
    const expiresAt = normalizeTimestamp(result.session_expiration_timestamp);
    if (result.session_expiration_timestamp !== undefined && expiresAt === null) {
      throw contract('sessions: session_expiration_timestamp is not a timestamp');
    }
    this.log.info('Trackers: opened a vendor session');
    return { expiresAt };
  }

  private async ensureClientId(): Promise<string> {
    if (!this.clientId) {
      this.clientId = await this.clientIds.ensureClientId(this.id, () => randomUUID());
    }
    return this.clientId;
  }

  // ── transport ───────────────────────────────────────────────────────────

  private async request(
    method: 'GET' | 'PUT' | 'POST',
    path: string,
    form?: Record<string, string>,
    opts: { skipStatus?: number } = {}
  ): Promise<unknown> {
    const clientId = await this.ensureClientId();
    const headers: Record<string, string> = {
      'User-Agent': TILE_USER_AGENT,
      tile_api_version: TILE_API_VERSION,
      tile_app_id: TILE_APP_ID,
      tile_app_version: TILE_APP_VERSION,
      tile_client_uuid: clientId,
      Accept: 'application/json',
    };
    if (this.cookies.size > 0) {
      headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';

    const base = (this.config.baseUrl ?? TILE_API_BASE).replace(/\/+$/, '');
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}/${path}`, {
        method,
        headers,
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      throw new TrackerProviderError('unavailable', `${method} ${pathLabel(path)}: ${(err as Error).message}`, {
        cause: err,
      });
    }

    this.keepCookies(response);

    if (opts.skipStatus !== undefined && response.status === opts.skipStatus) {
      return SKIPPED;
    }
    if (response.status === 401 || response.status === 403) {
      throw new TrackerProviderError(
        'unauthenticated',
        `${method} ${pathLabel(path)}: credentials rejected (HTTP ${response.status})`
      );
    }
    if (response.status === 429 || response.status >= 500) {
      throw new TrackerProviderError('unavailable', `${method} ${pathLabel(path)}: HTTP ${response.status}`);
    }
    if (!response.ok) {
      // A 4xx we don't expect means the endpoint or its inputs moved.
      throw contract(`${method} ${pathLabel(path)}: HTTP ${response.status}`);
    }

    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch (err) {
      throw new TrackerProviderError('contract', `${method} ${pathLabel(path)}: body is not JSON`, {
        cause: err,
      });
    }
  }

  private keepCookies(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const lines =
      typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : (headers.get('set-cookie') ?? '').split(/,(?=\s*[^;,=\s]+=)/).filter(Boolean);
    for (const line of lines) {
      const pair = line.split(';', 1)[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}

/** A detail call answered with the status the caller chose to skip. */
const SKIPPED = Symbol('skipped');

// ── response reading ──────────────────────────────────────────────────────

/** Map one `tiles/{id}` payload onto the provider seam. Exported for tests. */
export function mapTile(body: unknown, requestedId: string): ProviderTracker {
  const result = readObject(readResult(body, "tile detail"));
  if (!result) throw contract("tile detail: result is not an object");

  const uuid = result.tile_uuid ?? requestedId;
  if (typeof uuid !== 'string' || !uuid) throw contract('tile detail: tile_uuid is missing');
  const name = result.name;
  if (typeof name !== 'string') throw contract('tile detail: name is missing');
  const kind = typeof result.tile_type === 'string' ? result.tile_type : null;

  return {
    providerTrackerId: uuid,
    name,
    kind,
    // The owner's phones come back as trackers of kind PHONE; their own fixes
    // carry the client_uuid that marks a fix of a tag as the owner's.
    isReporter: kind === TILE_REPORTER_KIND,
    lastFix: readFix(result.last_tile_state, result),
  };
}

/**
 * The `details` allowlist (specs/modules/trackers.md, "The first provider").
 * Keys are stored flat, under the vendor's own names. A key not named here is
 * dropped, so a new vendor field is stored only after someone adds it. The
 * migration that trimmed the old stored payloads (002) carries the same list.
 */
export const TILE_STATE_DETAIL_KEYS = [
  'owned',
  'connection_state',
  'lost_timestamp',
  'battery_level',
  'altitude',
  'v_accuracy',
  'raw_h_accuracy',
  'speed',
  'speed_accuracy',
  'course',
  'course_accuracy',
  'advertised_rssi',
  'client_rssi',
  'discovery_timestamp',
  'connection_event_timestamp',
  'last_owner_update',
] as const;

/** Allowlisted keys read from the tracker itself rather than its last state. */
export const TILE_TRACKER_DETAIL_KEYS = ['battery_status'] as const;

/**
 * Copy the allowlisted keys that carry a value, as the vendor gave it. An
 * absent or null key is left out, so `details` never holds a null (migration
 * 002 trims old payloads the same way).
 */
function pick(source: Record<string, unknown>, keys: readonly string[], into: Record<string, unknown>): void {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) into[key] = value;
  }
}

function readFix(state: unknown, tile: Record<string, unknown>): ProviderFix | null {
  if (state === undefined || state === null) return null;
  const s = readObject(state);
  if (!s) throw contract('tile detail: last_tile_state is not an object');
  const at = normalizeTimestamp(s.timestamp);
  const { latitude, longitude } = s;
  if (at === null) throw contract('tile detail: last_tile_state.timestamp is not a timestamp');
  if (!isCoordinate(latitude, 90) || !isCoordinate(longitude, 180)) {
    throw contract('tile detail: last_tile_state has no usable latitude/longitude');
  }
  const acc = s.h_accuracy;
  const reporter = s.client_uuid;
  const details: Record<string, unknown> = {};
  pick(s, TILE_STATE_DETAIL_KEYS, details);
  pick(tile, TILE_TRACKER_DETAIL_KEYS, details);
  return {
    at,
    latitude,
    longitude,
    accuracyMeters: typeof acc === 'number' && Number.isFinite(acc) && acc >= 0 ? acc : null,
    reportedBy: typeof reporter === 'string' && reporter !== '' ? reporter : null,
    details,
  };
}

function isCoordinate(value: unknown, bound: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= bound;
}

function readResult(body: unknown, what: string): unknown {
  const obj = readObject(body);
  if (!obj || !('result' in obj)) throw contract(`${what}: response has no result`);
  return obj.result;
}

function readObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function contract(message: string): TrackerProviderError {
  return new TrackerProviderError('contract', message);
}

/** Never log a client or tracker id in a path. */
function pathLabel(path: string): string {
  if (path === 'tiles/tile_states') return path;
  return path.replace(/^(clients|tiles)\/[^/]+/, '$1/:id');
}
