/** Shared test helpers. Every id, name, token and coordinate is invented. */

import type { FastifyBaseLogger } from 'fastify';
import { MemoryLocationStore } from './memory-store.js';
import { LocationModule } from './service.js';
import { LocationRequesterError, type LocationRequester } from './types.js';

export const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLog,
  level: 'silent',
} as unknown as FastifyBaseLogger;

export const T0 = new Date('2026-01-01T12:00:00Z');
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

export const PHONE_A = '00000000-0000-4000-8000-00000000000a';
export const PHONE_B = '00000000-0000-4000-8000-00000000000b';
export const PHONE_C = '00000000-0000-4000-8000-00000000000c';

/** A requester stub: records each send, and fails as told per token. */
export class StubRequester implements LocationRequester {
  readonly kind = 'fcm';
  readonly sent: Array<{ token: string; requestId: string; ttlSeconds: number }> = [];
  /** token → what to throw. */
  readonly failures = new Map<string, 'unregistered' | 'failed'>();

  async request(token: string, requestId: string, ttlSeconds: number): Promise<void> {
    this.sent.push({ token, requestId, ttlSeconds });
    const failure = this.failures.get(token);
    if (failure === 'unregistered') throw new LocationRequesterError('unregistered', 'stub: token is dead');
    if (failure === 'failed') throw new Error('stub: push service unavailable');
  }
}

/** A module over a memory store, with a clock the test moves. */
export function makeModule(options: { requesters?: LocationRequester[]; requestSeconds?: number } = {}) {
  const store = new MemoryLocationStore();
  let nowMs = T0.getTime();
  const clock = {
    now: () => new Date(nowMs),
    advance: (ms: number) => void (nowMs += ms),
  };
  const location = new LocationModule({
    store,
    requesters: options.requesters ?? [],
    requestSeconds: options.requestSeconds ?? 60,
    log: silentLog,
    now: clock.now,
  });
  return { store, location, clock };
}

/** A position body as the app sends it, `meters` north of 10.0, 20.0. */
export function positionBody(deviceId: string, at: Date | string, extra: Record<string, unknown> = {}) {
  return {
    device_id: deviceId,
    at: typeof at === 'string' ? at : at.toISOString(),
    latitude: 10.0,
    longitude: 20.0,
    accuracy_meters: 12,
    trigger: 'periodic',
    ...extra,
  };
}
