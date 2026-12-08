/**
 * Validation of what the app sends: a device registration and a position.
 *
 * Hand-written rather than a route schema so that one position is judged the
 * same way alone and inside a batch, where each is judged on its own.
 */

import type { LocationTrigger } from '@jarvus/claude-assist-core';
import { isUuid } from './store.js';
import { TRIGGERS, type PositionInput, type PushRegistration } from './types.js';

/** A position may be at most this far ahead of the server's clock. */
export const MAX_FUTURE_MS = 5 * 60 * 1000;

/** The most positions in one batch. */
export const MAX_BATCH = 500;

/** An ISO-8601 date-time that states its UTC offset (`Z` or `±hh:mm`). */
const OFFSET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;

export type Judged<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function optNumber(
  body: Record<string, unknown>,
  key: string,
  min: number,
  max: number
): Judged<number | null> {
  const v = body[key];
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== 'number' || !Number.isFinite(v)) return fail(`${key} must be a number or null`);
  if (v < min || v > max) return fail(`${key} must be between ${min} and ${max}`);
  return { ok: true, value: v };
}

/** Parse a time that states its offset. Null when it does not, or does not parse. */
export function parseOffsetTime(value: unknown): Date | null {
  if (typeof value !== 'string' || !OFFSET_TIME.test(value)) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Judge one position. Unknown keys are ignored. */
export function judgePosition(body: unknown, now: Date): Judged<PositionInput> {
  if (!isObject(body)) return fail('a position must be an object');

  const deviceId = body.device_id;
  if (typeof deviceId !== 'string' || !isUuid(deviceId)) return fail('device_id must be a UUID');

  if (typeof body.at !== 'string') return fail('at must be a date-time string with a UTC offset');
  const at = parseOffsetTime(body.at);
  if (!at) return fail('at must be an ISO-8601 date-time with a UTC offset (Z or ±hh:mm)');
  if (at.getTime() > now.getTime() + MAX_FUTURE_MS) return fail('at is more than five minutes ahead of the server');

  const lat = body.latitude;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    return fail('latitude must be a number between -90 and 90');
  }
  const lon = body.longitude;
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return fail('longitude must be a number between -180 and 180');
  }

  const accuracy = optNumber(body, 'accuracy_meters', 0, Number.MAX_VALUE);
  if (!accuracy.ok) return accuracy;
  const altitude = optNumber(body, 'altitude_meters', -Number.MAX_VALUE, Number.MAX_VALUE);
  if (!altitude.ok) return altitude;
  const speed = optNumber(body, 'speed_mps', 0, Number.MAX_VALUE);
  if (!speed.ok) return speed;
  const heading = optNumber(body, 'heading_degrees', 0, 360);
  if (!heading.ok) return heading;

  const trigger = body.trigger;
  if (typeof trigger !== 'string' || !(TRIGGERS as readonly string[]).includes(trigger)) {
    return fail(`trigger must be one of ${TRIGGERS.join(', ')}`);
  }

  let requestId: string | null = null;
  if (body.request_id !== undefined && body.request_id !== null) {
    if (typeof body.request_id !== 'string' || !isUuid(body.request_id)) return fail('request_id must be a UUID');
    requestId = body.request_id;
  }
  if (trigger === 'request' && requestId === null) return fail('a position with trigger request needs its request_id');

  return {
    ok: true,
    value: {
      device_id: deviceId.toLowerCase(),
      at,
      latitude: lat,
      longitude: lon,
      accuracy_meters: accuracy.value,
      altitude_meters: altitude.value,
      speed_mps: speed.value,
      heading_degrees: heading.value,
      trigger: trigger as LocationTrigger,
      request_id: requestId?.toLowerCase() ?? null,
    },
  };
}

export interface DeviceBody {
  name: string;
  platform: string;
  push: PushRegistration | null;
}

const MAX_TEXT = 200;
const MAX_TOKEN = 4096;

/** Judge a registration body `{ name, platform, push?: { kind, token } }`. */
export function judgeDevice(body: unknown): Judged<DeviceBody> {
  if (!isObject(body)) return fail('the body must be an object');
  const text = (key: string, value: unknown): Judged<string> =>
    typeof value === 'string' && value.trim() !== '' && value.length <= MAX_TEXT
      ? { ok: true, value: value.trim() }
      : fail(`${key} must be a non-empty string of at most ${MAX_TEXT} characters`);
  const name = text('name', body.name);
  if (!name.ok) return name;
  const platform = text('platform', body.platform);
  if (!platform.ok) return platform;

  let push: PushRegistration | null = null;
  if (body.push !== undefined && body.push !== null) {
    if (!isObject(body.push)) return fail('push must be an object { kind, token } or null');
    const kind = text('push.kind', body.push.kind);
    if (!kind.ok) return kind;
    const token = body.push.token;
    if (typeof token !== 'string' || token.trim() === '' || token.length > MAX_TOKEN) {
      return fail('push.token must be a non-empty string');
    }
    push = { kind: kind.value, token };
  }
  return { ok: true, value: { name: name.value, platform: platform.value, push } };
}
