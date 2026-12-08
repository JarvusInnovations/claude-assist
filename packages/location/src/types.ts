/**
 * Location types — stored rows, the requester seam, and its errors.
 *
 * A position is where one device was at a stated time, within its accuracy.
 * Nothing in this vocabulary says where the owner is.
 */

import type { LocationTrigger } from '@jarvus/claude-assist-core';

export const TRIGGERS: readonly LocationTrigger[] = ['request', 'periodic', 'foreground'];

/** One row of location.devices. The push token is here and nowhere public. */
export interface DeviceRow {
  device_id: string;
  name: string;
  platform: string;
  push_kind: string | null;
  push_token: string | null;
  registered_at: Date;
  updated_at: Date;
  retired_at: Date | null;
  last_position_id: string | null;
  last_at: Date | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_accuracy_meters: number | null;
}

/** One row of location.positions. */
export interface PositionRow {
  id: string;
  device_id: string;
  at: Date;
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  altitude_meters: number | null;
  speed_mps: number | null;
  heading_degrees: number | null;
  trigger: LocationTrigger;
  request_id: string | null;
  received_at: Date;
}

/** One row of location.requests; the status is worked out when read. */
export interface RequestRow {
  id: string;
  device_id: string;
  reason: string;
  sent_at: Date;
  answered_at: Date | null;
  position_id: string | null;
  error: string | null;
}

/** A position as the app reports it, once validated. */
export interface PositionInput {
  device_id: string;
  at: Date;
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  altitude_meters: number | null;
  speed_mps: number | null;
  heading_degrees: number | null;
  trigger: LocationTrigger;
  request_id: string | null;
}

export interface PushRegistration {
  kind: string;
  token: string;
}

export interface DeviceInput {
  deviceId: string;
  name: string;
  platform: string;
  /** null: the device cannot be asked. */
  push: PushRegistration | null;
}

// ── Requester seam ────────────────────────────────────────────────────────

/** Sends one location request to one device, through one push service. */
export interface LocationRequester {
  /** The push kind it serves, e.g. `fcm`. */
  readonly kind: string;
  /**
   * Send the request. Throws LocationRequesterError with code `unregistered`
   * when the push service says the token is dead; anything else thrown is
   * recorded on the request.
   */
  request(token: string, requestId: string, ttlSeconds: number): Promise<void>;
}

export type LocationRequesterErrorCode = 'unregistered' | 'failed';

export class LocationRequesterError extends Error {
  readonly code: LocationRequesterErrorCode;
  constructor(code: LocationRequesterErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LocationRequesterError';
    this.code = code;
  }
}

export function isUnregistered(err: unknown): boolean {
  return err instanceof LocationRequesterError && err.code === 'unregistered';
}
