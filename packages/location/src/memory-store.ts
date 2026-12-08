/**
 * In-memory LocationStore — the seam the service and route tests drive.
 *
 * It reproduces the invariants the migration enforces: positions are unique
 * on (device, at), the denormalized newest position only moves forward, and a
 * retired device keeps its positions.
 */

import { randomUUID } from 'node:crypto';
import { nearer, type LocationStore, type PositionQuery, type RequestQuery } from './store.js';
import type { DeviceInput, DeviceRow, PositionInput, PositionRow, RequestRow } from './types.js';

export class MemoryLocationStore implements LocationStore {
  readonly devices: DeviceRow[] = [];
  readonly positions: PositionRow[] = [];
  readonly requests: RequestRow[] = [];

  async upsertDevice(input: DeviceInput, at: Date): Promise<{ device: DeviceRow; created: boolean }> {
    const existing = this.devices.find((d) => d.device_id === input.deviceId);
    if (existing) {
      existing.name = input.name;
      existing.platform = input.platform;
      existing.push_kind = input.push?.kind ?? null;
      existing.push_token = input.push?.token ?? null;
      existing.updated_at = at;
      existing.retired_at = null;
      return { device: { ...existing }, created: false };
    }
    const row: DeviceRow = {
      device_id: input.deviceId,
      name: input.name,
      platform: input.platform,
      push_kind: input.push?.kind ?? null,
      push_token: input.push?.token ?? null,
      registered_at: at,
      updated_at: at,
      retired_at: null,
      last_position_id: null,
      last_at: null,
      last_latitude: null,
      last_longitude: null,
      last_accuracy_meters: null,
    };
    this.devices.push(row);
    return { device: { ...row }, created: true };
  }

  async retireDevice(deviceId: string, at: Date): Promise<boolean> {
    const d = this.devices.find((row) => row.device_id === deviceId);
    if (!d) return false;
    d.retired_at ??= at;
    return true;
  }

  async getDevice(deviceId: string): Promise<DeviceRow | null> {
    const d = this.devices.find((row) => row.device_id === deviceId);
    return d ? { ...d } : null;
  }

  async listDevices(): Promise<DeviceRow[]> {
    return this.devices
      .filter((d) => d.retired_at === null)
      .sort((a, b) => a.name.localeCompare(b.name) || a.device_id.localeCompare(b.device_id))
      .map((d) => ({ ...d }));
  }

  async clearPush(deviceId: string, at: Date): Promise<void> {
    const d = this.devices.find((row) => row.device_id === deviceId);
    if (!d) return;
    d.push_kind = null;
    d.push_token = null;
    d.updated_at = at;
  }

  async insertPosition(input: PositionInput, receivedAt: Date): Promise<{ position: PositionRow; created: boolean }> {
    const existing = this.positions.find(
      (p) => p.device_id === input.device_id && p.at.getTime() === input.at.getTime()
    );
    if (existing) return { position: { ...existing }, created: false };
    const row: PositionRow = { id: randomUUID(), ...input, received_at: receivedAt };
    this.positions.push(row);
    const d = this.devices.find((x) => x.device_id === input.device_id);
    if (d && (d.last_at === null || d.last_at < row.at)) {
      d.last_position_id = row.id;
      d.last_at = row.at;
      d.last_latitude = row.latitude;
      d.last_longitude = row.longitude;
      d.last_accuracy_meters = row.accuracy_meters;
    }
    return { position: { ...row }, created: true };
  }

  async getPosition(id: string): Promise<PositionRow | null> {
    const p = this.positions.find((row) => row.id === id);
    return p ? { ...p } : null;
  }

  async listPositions(query: PositionQuery): Promise<PositionRow[]> {
    return this.positions
      .filter(
        (p) =>
          (!query.deviceId || p.device_id === query.deviceId) &&
          (!query.since || p.at >= query.since) &&
          (!query.until || p.at <= query.until)
      )
      .sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id))
      .slice(0, query.limit)
      .map((p) => ({ ...p }));
  }

  async nearestPosition(deviceId: string, at: Date, withinMs: number): Promise<PositionRow | null> {
    const t = at.getTime();
    const mine = this.positions.filter((p) => p.device_id === deviceId && Math.abs(p.at.getTime() - t) <= withinMs);
    const before = mine.filter((p) => p.at.getTime() <= t).sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null;
    const after = mine.filter((p) => p.at.getTime() > t).sort((a, b) => a.at.getTime() - b.at.getTime())[0] ?? null;
    const n = nearer(at, before, after);
    return n ? { ...n } : null;
  }

  async latestPosition(deviceId: string): Promise<PositionRow | null> {
    const p = this.positions
      .filter((row) => row.device_id === deviceId)
      .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
    return p ? { ...p } : null;
  }

  async createRequest(input: { deviceId: string; reason: string; sentAt: Date }): Promise<RequestRow> {
    const row: RequestRow = {
      id: randomUUID(),
      device_id: input.deviceId,
      reason: input.reason,
      sent_at: input.sentAt,
      answered_at: null,
      position_id: null,
      error: null,
    };
    this.requests.push(row);
    return { ...row };
  }

  async failRequest(id: string, error: string): Promise<void> {
    const r = this.requests.find((row) => row.id === id);
    if (r) r.error = error;
  }

  async answerRequest(id: string, deviceId: string, positionId: string, at: Date): Promise<RequestRow | null> {
    const r = this.requests.find((row) => row.id === id && row.device_id === deviceId);
    if (!r) return null;
    r.answered_at ??= at;
    r.position_id ??= positionId;
    return { ...r };
  }

  async getRequests(ids: string[]): Promise<RequestRow[]> {
    return this.requests
      .filter((r) => ids.includes(r.id))
      .sort((a, b) => a.sent_at.getTime() - b.sent_at.getTime())
      .map((r) => ({ ...r }));
  }

  async pendingRequest(deviceId: string, sentSince: Date): Promise<RequestRow | null> {
    const r = this.requests
      .filter((row) => row.device_id === deviceId && !row.answered_at && !row.error && row.sent_at > sentSince)
      .sort((a, b) => b.sent_at.getTime() - a.sent_at.getTime())[0];
    return r ? { ...r } : null;
  }

  async listRequests(query: RequestQuery): Promise<RequestRow[]> {
    return this.requests
      .filter((r) => !query.since || r.sent_at >= query.since)
      .sort((a, b) => b.sent_at.getTime() - a.sent_at.getTime() || a.id.localeCompare(b.id))
      .slice(0, query.limit)
      .map((r) => ({ ...r }));
  }
}
