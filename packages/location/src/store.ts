/**
 * Location store.
 *
 * `LocationStore` is an interface so the service and routes are testable
 * without Postgres (see memory-store.ts). PgLocationStore is the production
 * implementation over the `location` schema.
 */

import type postgres from 'postgres';
import type { DeviceInput, DeviceRow, PositionInput, PositionRow, RequestRow } from './types.js';

export interface PositionQuery {
  deviceId?: string;
  since?: Date;
  until?: Date;
  limit: number;
}

export interface RequestQuery {
  since?: Date;
  limit: number;
}

export interface LocationStore {
  /**
   * Insert or update a device. Keeps registered_at; sets name, platform and
   * push from the input (null push clears it); clears retired_at. `created` is
   * true when the device id was new.
   */
  upsertDevice(input: DeviceInput, at: Date): Promise<{ device: DeviceRow; created: boolean }>;
  /** Retire a device (keeps the first retired_at). False when the id is unknown. */
  retireDevice(deviceId: string, at: Date): Promise<boolean>;
  getDevice(deviceId: string): Promise<DeviceRow | null>;
  /** Registered devices, retired ones left out, by name. */
  listDevices(): Promise<DeviceRow[]>;
  /** Forget a device's push (its token was dead). */
  clearPush(deviceId: string, at: Date): Promise<void>;

  /**
   * Insert a position unless the device already has one at the same `at`.
   * `created` false returns the stored one. A new position newer than the
   * device's newest becomes its denormalized newest.
   */
  insertPosition(input: PositionInput, receivedAt: Date): Promise<{ position: PositionRow; created: boolean }>;
  getPosition(id: string): Promise<PositionRow | null>;
  /** Newest first. */
  listPositions(query: PositionQuery): Promise<PositionRow[]>;
  /** The device's position nearest in time to `at`, before or after, within `withinMs`; ties go to the later. */
  nearestPosition(deviceId: string, at: Date, withinMs: number): Promise<PositionRow | null>;
  latestPosition(deviceId: string): Promise<PositionRow | null>;

  createRequest(input: { deviceId: string; reason: string; sentAt: Date }): Promise<RequestRow>;
  /** Record why a request could not be sent. */
  failRequest(id: string, error: string): Promise<void>;
  /** Mark a request answered by a position, unless it already was. Null when the id is unknown or not that device's. */
  answerRequest(id: string, deviceId: string, positionId: string, at: Date): Promise<RequestRow | null>;
  getRequests(ids: string[]): Promise<RequestRow[]>;
  /** The device's newest request that is unanswered, has no error, and was sent after `sentSince`. */
  pendingRequest(deviceId: string, sentSince: Date): Promise<RequestRow | null>;
  /** Newest first. */
  listRequests(query: RequestQuery): Promise<RequestRow[]>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string): boolean => UUID_RE.test(s);

export class PgLocationStore implements LocationStore {
  constructor(private sql: postgres.Sql) {}

  async upsertDevice(input: DeviceInput, at: Date): Promise<{ device: DeviceRow; created: boolean }> {
    const [row] = await this.sql<(DeviceRow & { created: boolean })[]>`
      INSERT INTO location.devices (device_id, name, platform, push_kind, push_token, registered_at, updated_at)
      VALUES (${input.deviceId}, ${input.name}, ${input.platform},
              ${input.push?.kind ?? null}, ${input.push?.token ?? null}, ${at}, ${at})
      ON CONFLICT (device_id) DO UPDATE SET
        name = EXCLUDED.name,
        platform = EXCLUDED.platform,
        push_kind = EXCLUDED.push_kind,
        push_token = EXCLUDED.push_token,
        updated_at = EXCLUDED.updated_at,
        retired_at = NULL
      RETURNING *, (xmax = 0) AS created
    `;
    const { created, ...device } = row!;
    return { device, created };
  }

  async retireDevice(deviceId: string, at: Date): Promise<boolean> {
    const result = await this.sql`
      UPDATE location.devices SET retired_at = COALESCE(retired_at, ${at})
      WHERE device_id = ${deviceId}
    `;
    return result.count > 0;
  }

  async getDevice(deviceId: string): Promise<DeviceRow | null> {
    const [row] = await this.sql<DeviceRow[]>`SELECT * FROM location.devices WHERE device_id = ${deviceId}`;
    return row ?? null;
  }

  async listDevices(): Promise<DeviceRow[]> {
    return this.sql<DeviceRow[]>`
      SELECT * FROM location.devices WHERE retired_at IS NULL ORDER BY name, device_id
    `;
  }

  async clearPush(deviceId: string, at: Date): Promise<void> {
    await this.sql`
      UPDATE location.devices SET push_kind = NULL, push_token = NULL, updated_at = ${at}
      WHERE device_id = ${deviceId}
    `;
  }

  async insertPosition(input: PositionInput, receivedAt: Date): Promise<{ position: PositionRow; created: boolean }> {
    return this.sql.begin(async (rawTx) => {
      // postgres.js's TransactionSql type drops the tagged-template call
      // signature even though it is present at runtime.
      const tx = rawTx as unknown as postgres.Sql;
      const [row] = await tx<PositionRow[]>`
        INSERT INTO location.positions
          (device_id, at, latitude, longitude, accuracy_meters, altitude_meters, speed_mps,
           heading_degrees, trigger, request_id, received_at)
        VALUES (${input.device_id}, ${input.at}, ${input.latitude}, ${input.longitude},
                ${input.accuracy_meters}, ${input.altitude_meters}, ${input.speed_mps},
                ${input.heading_degrees}, ${input.trigger}, ${input.request_id}, ${receivedAt})
        ON CONFLICT (device_id, at) DO NOTHING
        RETURNING *
      `;
      if (!row) {
        const [existing] = await tx<PositionRow[]>`
          SELECT * FROM location.positions WHERE device_id = ${input.device_id} AND at = ${input.at}
        `;
        return { position: existing!, created: false };
      }
      await tx`
        UPDATE location.devices SET
          last_position_id = ${row.id},
          last_at = ${row.at},
          last_latitude = ${row.latitude},
          last_longitude = ${row.longitude},
          last_accuracy_meters = ${row.accuracy_meters}
        WHERE device_id = ${input.device_id}
          AND (last_at IS NULL OR last_at < ${row.at})
      `;
      return { position: row, created: true };
    }) as Promise<{ position: PositionRow; created: boolean }>;
  }

  async getPosition(id: string): Promise<PositionRow | null> {
    const [row] = await this.sql<PositionRow[]>`SELECT * FROM location.positions WHERE id = ${id}`;
    return row ?? null;
  }

  async listPositions(query: PositionQuery): Promise<PositionRow[]> {
    return this.sql<PositionRow[]>`
      SELECT * FROM location.positions
      WHERE TRUE
        ${query.deviceId ? this.sql`AND device_id = ${query.deviceId}` : this.sql``}
        ${query.since ? this.sql`AND at >= ${query.since}` : this.sql``}
        ${query.until ? this.sql`AND at <= ${query.until}` : this.sql``}
      ORDER BY at DESC, id
      LIMIT ${query.limit}
    `;
  }

  async nearestPosition(deviceId: string, at: Date, withinMs: number): Promise<PositionRow | null> {
    const from = new Date(at.getTime() - withinMs);
    const to = new Date(at.getTime() + withinMs);
    // The nearest on each side through the (device_id, at) index, then the nearer of the two.
    const [before] = await this.sql<PositionRow[]>`
      SELECT * FROM location.positions
      WHERE device_id = ${deviceId} AND at >= ${from} AND at <= ${at}
      ORDER BY at DESC LIMIT 1
    `;
    const [after] = await this.sql<PositionRow[]>`
      SELECT * FROM location.positions
      WHERE device_id = ${deviceId} AND at > ${at} AND at <= ${to}
      ORDER BY at ASC LIMIT 1
    `;
    return nearer(at, before ?? null, after ?? null);
  }

  async latestPosition(deviceId: string): Promise<PositionRow | null> {
    const [row] = await this.sql<PositionRow[]>`
      SELECT * FROM location.positions WHERE device_id = ${deviceId} ORDER BY at DESC LIMIT 1
    `;
    return row ?? null;
  }

  async createRequest(input: { deviceId: string; reason: string; sentAt: Date }): Promise<RequestRow> {
    const [row] = await this.sql<RequestRow[]>`
      INSERT INTO location.requests (device_id, reason, sent_at)
      VALUES (${input.deviceId}, ${input.reason}, ${input.sentAt})
      RETURNING *
    `;
    return row!;
  }

  async failRequest(id: string, error: string): Promise<void> {
    await this.sql`UPDATE location.requests SET error = ${error} WHERE id = ${id}`;
  }

  async answerRequest(id: string, deviceId: string, positionId: string, at: Date): Promise<RequestRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await this.sql<RequestRow[]>`
      UPDATE location.requests SET
        answered_at = COALESCE(answered_at, ${at}),
        position_id = COALESCE(position_id, ${positionId})
      WHERE id = ${id} AND device_id = ${deviceId}
      RETURNING *
    `;
    return row ?? null;
  }

  async getRequests(ids: string[]): Promise<RequestRow[]> {
    const valid = ids.filter(isUuid);
    if (valid.length === 0) return [];
    return this.sql<RequestRow[]>`
      SELECT * FROM location.requests WHERE id = ANY(${valid}::uuid[]) ORDER BY sent_at, id
    `;
  }

  async pendingRequest(deviceId: string, sentSince: Date): Promise<RequestRow | null> {
    const [row] = await this.sql<RequestRow[]>`
      SELECT * FROM location.requests
      WHERE device_id = ${deviceId} AND answered_at IS NULL AND error IS NULL AND sent_at > ${sentSince}
      ORDER BY sent_at DESC LIMIT 1
    `;
    return row ?? null;
  }

  async listRequests(query: RequestQuery): Promise<RequestRow[]> {
    return this.sql<RequestRow[]>`
      SELECT * FROM location.requests
      ${query.since ? this.sql`WHERE sent_at >= ${query.since}` : this.sql``}
      ORDER BY sent_at DESC, id
      LIMIT ${query.limit}
    `;
  }
}

/** The nearer in time of two candidates; a tie goes to the later. */
export function nearer<T extends { at: Date }>(at: Date, before: T | null, after: T | null): T | null {
  if (!before) return after;
  if (!after) return before;
  const db = at.getTime() - before.at.getTime();
  const da = after.at.getTime() - at.getTime();
  return da <= db ? after : before;
}
