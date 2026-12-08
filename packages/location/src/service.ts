/**
 * The location module's service: what the routes call, and what it decorates
 * the host with as `fastify.location` (the core LocationService contract).
 *
 *   - Devices register themselves; every registered device is the owner's.
 *   - Positions are stored once per (device, at) and never pruned. A position
 *     that carries a request_id marks that request answered, even late, and
 *     every stored position is emitted to in-process listeners.
 *   - request(reason) asks every registered device with push, through the
 *     requester for its push kind. At most one request per device is pending:
 *     a second caller joins it. A dead token clears the device's push; any
 *     other failure is recorded on the request, which is then not pending.
 *
 * A push token is used here and nowhere else: no return value carries it and
 * no log line names it.
 */

import { EventEmitter } from 'node:events';
import type { FastifyBaseLogger } from 'fastify';
import type {
  LocationDevice,
  LocationPosition,
  LocationPositionListener,
  LocationRequest,
  LocationService,
} from '@jarvus/claude-assist-core';
import { isUuid, type LocationStore, type PositionQuery, type RequestQuery } from './store.js';
import {
  isUnregistered,
  type DeviceInput,
  type DeviceRow,
  type LocationRequester,
  type PositionInput,
  type PositionRow,
  type RequestRow,
} from './types.js';

export const DEFAULT_REQUEST_SECONDS = 60;

export interface LocationModuleOptions {
  store: LocationStore;
  /** One per push kind. Empty: nothing is asked. */
  requesters?: LocationRequester[];
  requestSeconds?: number;
  log: FastifyBaseLogger;
  now?: () => Date;
}

export class LocationModule implements LocationService {
  readonly store: LocationStore;
  readonly requestSeconds: number;
  private readonly requesters = new Map<string, LocationRequester>();
  private readonly log: FastifyBaseLogger;
  private readonly now: () => Date;
  private readonly events = new EventEmitter();
  /** request() runs one at a time, so two callers never send two requests to one device. */
  private requesting: Promise<unknown> = Promise.resolve();

  constructor(options: LocationModuleOptions) {
    this.store = options.store;
    this.requestSeconds = options.requestSeconds ?? DEFAULT_REQUEST_SECONDS;
    for (const r of options.requesters ?? []) this.requesters.set(r.kind, r);
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
    this.events.setMaxListeners(0);
  }

  /** The push kinds something can be asked through. */
  get requesterKinds(): string[] {
    return [...this.requesters.keys()];
  }

  canAsk(device: Pick<DeviceRow, 'push_kind' | 'push_token' | 'retired_at'>): boolean {
    return (
      device.retired_at === null &&
      device.push_kind !== null &&
      device.push_token !== null &&
      this.requesters.has(device.push_kind)
    );
  }

  // ── devices ─────────────────────────────────────────────────────────────

  async register(input: DeviceInput): Promise<{ device: DeviceRow; created: boolean }> {
    const result = await this.store.upsertDevice(input, this.now());
    this.log.info(
      { device: input.deviceId, created: result.created, push: input.push?.kind ?? null },
      'Location: device registered'
    );
    return result;
  }

  async retire(deviceId: string): Promise<boolean> {
    const done = await this.store.retireDevice(deviceId, this.now());
    if (done) this.log.info({ device: deviceId }, 'Location: device retired');
    return done;
  }

  async devices(): Promise<LocationDevice[]> {
    const rows = await this.store.listDevices();
    const out: LocationDevice[] = [];
    for (const d of rows) {
      const latest = d.last_position_id ? await this.store.getPosition(d.last_position_id) : null;
      out.push(this.toDevice(d, latest));
    }
    return out;
  }

  toDevice(d: DeviceRow, latest: PositionRow | null): LocationDevice {
    return {
      device_id: d.device_id,
      name: d.name,
      platform: d.platform,
      push_kind: d.push_kind,
      can_ask: this.canAsk(d),
      registered_at: d.registered_at,
      latest: latest ? toPosition(latest) : null,
    };
  }

  // ── positions ───────────────────────────────────────────────────────────

  /**
   * Store one validated position. `null` when its device is unknown or
   * retired. A new position that carries a request_id marks that request
   * answered; then it is emitted.
   */
  async report(input: PositionInput): Promise<{ position: LocationPosition; created: boolean } | null> {
    const device = await this.store.getDevice(input.device_id);
    if (!device || device.retired_at !== null) return null;
    const receivedAt = this.now();
    const { position, created } = await this.store.insertPosition(input, receivedAt);
    // The request the body names. On a replay too: the stored position may be
    // an earlier copy (a cached fix whose `at` equals a stored periodic one),
    // or the module may have stopped between the insert and the answer.
    let newlyAnswered = false;
    if (input.request_id) {
      const [before] = await this.store.getRequests([input.request_id]);
      if (before && before.device_id === position.device_id) {
        await this.store.answerRequest(before.id, position.device_id, position.id, receivedAt);
        newlyAnswered = before.answered_at === null;
      } else {
        this.log.warn({ device: position.device_id }, 'Location: a position named a request that is not this device’s');
      }
    }
    // The event carries the request it answers, as the body named it.
    const out = toPosition(position);
    const emitted = input.request_id && !out.request_id ? { ...out, request_id: input.request_id } : out;
    if (created || newlyAnswered) this.emit(emitted);
    return { position: out, created };
  }

  async nearest(deviceId: string, at: Date, withinSeconds: number): Promise<LocationPosition | null> {
    const row = await this.store.nearestPosition(deviceId, at, withinSeconds * 1000);
    return row ? toPosition(row) : null;
  }

  async latest(deviceId: string): Promise<LocationPosition | null> {
    const row = await this.store.latestPosition(deviceId);
    return row ? toPosition(row) : null;
  }

  async position(id: string): Promise<LocationPosition | null> {
    if (!isUuid(id)) return null;
    const row = await this.store.getPosition(id);
    return row ? toPosition(row) : null;
  }

  async positions(query: PositionQuery): Promise<LocationPosition[]> {
    return (await this.store.listPositions(query)).map(toPosition);
  }

  on(event: 'position', listener: LocationPositionListener): () => void {
    const wrapped = (p: LocationPosition) => {
      try {
        listener(p);
      } catch (err) {
        this.log.warn({ err }, 'Location: a position listener threw');
      }
    };
    this.events.on(event, wrapped);
    return () => void this.events.off(event, wrapped);
  }

  private emit(position: LocationPosition): void {
    this.events.emit('position', position);
  }

  // ── requests ────────────────────────────────────────────────────────────

  request(reason: string): Promise<LocationRequest[]> {
    const run = this.requesting.then(() => this.requestNow(reason));
    this.requesting = run.catch(() => {});
    return run;
  }

  private async requestNow(reason: string): Promise<LocationRequest[]> {
    if (this.requesters.size === 0) return [];
    const now = this.now();
    const devices = (await this.store.listDevices()).filter((d) => this.canAsk(d));
    const sentSince = new Date(now.getTime() - this.requestSeconds * 1000);
    const rows = await Promise.all(
      devices.map(async (d) => {
        const pending = await this.store.pendingRequest(d.device_id, sentSince);
        if (pending) return pending;
        const row = await this.store.createRequest({ deviceId: d.device_id, reason, sentAt: now });
        const requester = this.requesters.get(d.push_kind!)!;
        try {
          await requester.request(d.push_token!, row.id, this.requestSeconds);
          return row;
        } catch (err) {
          if (isUnregistered(err)) {
            await this.store.clearPush(d.device_id, this.now());
            await this.store.failRequest(row.id, 'unregistered');
            this.log.warn({ device: d.device_id, request: row.id }, 'Location: push token is dead, device push cleared');
            return { ...row, error: 'unregistered' };
          }
          const error = (err as Error)?.message || 'request failed';
          await this.store.failRequest(row.id, error);
          this.log.warn({ device: d.device_id, request: row.id, error }, 'Location: request could not be sent');
          return { ...row, error };
        }
      })
    );
    return rows.map((r) => this.toRequest(r, now));
  }

  async requests(ids: string[]): Promise<LocationRequest[]> {
    const now = this.now();
    return (await this.store.getRequests(ids)).map((r) => this.toRequest(r, now));
  }

  async listRequests(query: RequestQuery): Promise<LocationRequest[]> {
    const now = this.now();
    return (await this.store.listRequests(query)).map((r) => this.toRequest(r, now));
  }

  toRequest(r: RequestRow, now: Date): LocationRequest {
    const expiresAt = new Date(r.sent_at.getTime() + this.requestSeconds * 1000);
    const status = r.answered_at
      ? 'answered'
      : r.error
        ? 'failed'
        : now.getTime() < expiresAt.getTime()
          ? 'pending'
          : 'timed_out';
    return {
      id: r.id,
      device_id: r.device_id,
      reason: r.reason,
      sent_at: r.sent_at,
      expires_at: expiresAt,
      answered_at: r.answered_at,
      position_id: r.position_id,
      error: r.error,
      status,
    };
  }

  /**
   * Resolve once every one of `ids` is answered, or after `ms`, whichever
   * comes first. Listens for answering positions; never polls.
   */
  async waitForAnswers(ids: string[], ms: number): Promise<void> {
    if (ids.length === 0 || ms <= 0) return;
    const open = new Set(ids);
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve) => (done = resolve));
    // Listen before reading the requests, so an answer stored in between is not missed.
    const off = this.on('position', (p) => {
      if (p.request_id && open.delete(p.request_id) && open.size === 0) done();
    });
    const timer = setTimeout(() => done(), ms);
    try {
      for (const r of await this.store.getRequests(ids)) if (r.answered_at) open.delete(r.id);
      if (open.size === 0) done();
      await finished;
    } finally {
      clearTimeout(timer);
      off();
    }
  }
}

export function toPosition(p: PositionRow): LocationPosition {
  return {
    id: p.id,
    device_id: p.device_id,
    at: p.at,
    latitude: p.latitude,
    longitude: p.longitude,
    accuracy_meters: p.accuracy_meters,
    altitude_meters: p.altitude_meters,
    speed_mps: p.speed_mps,
    heading_degrees: p.heading_degrees,
    trigger: p.trigger,
    request_id: p.request_id,
    received_at: p.received_at,
  };
}
