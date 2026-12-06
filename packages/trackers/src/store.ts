/**
 * Trackers store.
 *
 * `TrackerStore` is an interface so the poller and the rules are testable
 * without Postgres (see memory-store.ts). PgTrackerStore is the production
 * implementation over the `trackers` schema.
 */

import type postgres from 'postgres';
import type { ClientIdStore } from './providers/tile.js';
import type {
  AlertPriority,
  ConditionRow,
  FixRow,
  ProviderFix,
  RuleName,
  TrackerRow,
} from './types.js';

export interface UpsertTrackerInput {
  provider: string;
  providerTrackerId: string;
  name: string;
  kind: string | null;
}

export interface FixQuery {
  since?: Date;
  until?: Date;
  limit: number;
}

export interface ConditionQuery {
  /** true → only open conditions; otherwise open and closed, newest first. */
  openOnly: boolean;
  limit: number;
}

export interface TrackerStore extends ClientIdStore {
  /** Insert or update a tracker; keeps first_seen_at, sets last_polled_at, clears missing_since. */
  upsertTracker(input: UpsertTrackerInput, polledAt: Date): Promise<TrackerRow>;

  /**
   * Insert a fix unless one with the same fix time exists for the tracker.
   * Returns the new row, or null when the fix was already stored. A new fix
   * newer than the tracker's newest becomes its denormalized newest fix.
   */
  insertFix(trackerId: string, fix: ProviderFix, raw: unknown, observedAt: Date): Promise<FixRow | null>;

  /** Mark every tracker of `provider` not in `seenIds` as missing (if not already). */
  markMissing(provider: string, seenIds: string[], at: Date): Promise<number>;

  listTrackers(): Promise<TrackerRow[]>;
  getTracker(id: string): Promise<TrackerRow | null>;
  listFixes(trackerId: string, query: FixQuery): Promise<FixRow[]>;

  getOpenCondition(trackerId: string, rule: RuleName): Promise<ConditionRow | null>;
  openCondition(input: {
    trackerId: string;
    rule: RuleName;
    priority: AlertPriority;
    openedAt: Date;
    openedFixId: string | null;
  }): Promise<ConditionRow>;
  markAnnounced(conditionId: string, at: Date): Promise<void>;
  markReminded(conditionId: string, at: Date): Promise<void>;
  closeCondition(conditionId: string, at: Date): Promise<void>;
  listConditions(query: ConditionQuery): Promise<ConditionRow[]>;
}

/** postgres.js may hand JSONB back as a string. */
function parseJsonField(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

const TRACKER_COLUMNS =`id, provider, provider_tracker_id, name, kind, first_seen_at, last_polled_at,
  missing_since, last_fix_id, last_fix_at, last_latitude, last_longitude, last_accuracy_meters`;

export class PgTrackerStore implements TrackerStore {
  constructor(private sql: postgres.Sql) {}

  async ensureClientId(provider: string, mint: () => string): Promise<string> {
    await this.sql`
      INSERT INTO trackers.provider_state (provider, client_id)
      VALUES (${provider}, ${mint()})
      ON CONFLICT (provider) DO NOTHING
    `;
    const [row] = await this.sql<{ client_id: string }[]>`
      SELECT client_id FROM trackers.provider_state WHERE provider = ${provider}
    `;
    if (!row) throw new Error(`trackers.provider_state has no row for ${provider}`);
    return row.client_id;
  }

  async upsertTracker(input: UpsertTrackerInput, polledAt: Date): Promise<TrackerRow> {
    const [row] = await this.sql<TrackerRow[]>`
      INSERT INTO trackers.trackers
        (provider, provider_tracker_id, name, kind, first_seen_at, last_polled_at)
      VALUES (${input.provider}, ${input.providerTrackerId}, ${input.name}, ${input.kind},
              ${polledAt}, ${polledAt})
      ON CONFLICT (provider, provider_tracker_id) DO UPDATE SET
        name = EXCLUDED.name,
        kind = EXCLUDED.kind,
        last_polled_at = EXCLUDED.last_polled_at,
        missing_since = NULL
      RETURNING ${this.sql.unsafe(TRACKER_COLUMNS)}
    `;
    return row!;
  }

  async insertFix(
    trackerId: string,
    fix: ProviderFix,
    raw: unknown,
    observedAt: Date
  ): Promise<FixRow | null> {
    return this.sql.begin(async (rawTx) => {
      // postgres.js's TransactionSql type drops the tagged-template call
      // signature even though it is present at runtime (same cast as siblings).
      const tx = rawTx as unknown as postgres.Sql;
      const [row] = await tx<FixRow[]>`
        INSERT INTO trackers.fixes
          (tracker_id, fix_at, latitude, longitude, accuracy_meters, observed_at, raw)
        VALUES (${trackerId}, ${fix.at}, ${fix.latitude}, ${fix.longitude},
                ${fix.accuracyMeters}, ${observedAt}, ${tx.json((raw ?? {}) as postgres.JSONValue)})
        ON CONFLICT (tracker_id, fix_at) DO NOTHING
        RETURNING *
      `;
      if (!row) return null;
      await tx`
        UPDATE trackers.trackers SET
          last_fix_id = ${row.id},
          last_fix_at = ${row.fix_at},
          last_latitude = ${row.latitude},
          last_longitude = ${row.longitude},
          last_accuracy_meters = ${row.accuracy_meters}
        WHERE id = ${trackerId}
          AND (last_fix_at IS NULL OR last_fix_at < ${row.fix_at})
      `;
      return row;
    }) as Promise<FixRow | null>;
  }

  async markMissing(provider: string, seenIds: string[], at: Date): Promise<number> {
    const result = await this.sql`
      UPDATE trackers.trackers SET missing_since = ${at}
      WHERE provider = ${provider}
        AND missing_since IS NULL
        AND NOT (provider_tracker_id = ANY(${seenIds}::text[]))
    `;
    return result.count;
  }

  async listTrackers(): Promise<TrackerRow[]> {
    return this.sql<TrackerRow[]>`
      SELECT ${this.sql.unsafe(TRACKER_COLUMNS)} FROM trackers.trackers ORDER BY name, id
    `;
  }

  async getTracker(id: string): Promise<TrackerRow | null> {
    const [row] = await this.sql<TrackerRow[]>`
      SELECT ${this.sql.unsafe(TRACKER_COLUMNS)} FROM trackers.trackers WHERE id = ${id}
    `;
    return row ?? null;
  }

  async listFixes(trackerId: string, query: FixQuery): Promise<FixRow[]> {
    const rows = await this.sql<FixRow[]>`
      SELECT * FROM trackers.fixes
      WHERE tracker_id = ${trackerId}
        ${query.since ? this.sql`AND fix_at >= ${query.since}` : this.sql``}
        ${query.until ? this.sql`AND fix_at <= ${query.until}` : this.sql``}
      ORDER BY fix_at DESC
      LIMIT ${query.limit}
    `;
    return rows.map((row) => ({ ...row, raw: parseJsonField(row.raw) }));
  }

  async getOpenCondition(trackerId: string, rule: RuleName): Promise<ConditionRow | null> {
    const [row] = await this.sql<ConditionRow[]>`
      SELECT * FROM trackers.conditions
      WHERE tracker_id = ${trackerId} AND rule = ${rule} AND closed_at IS NULL
    `;
    return row ?? null;
  }

  async openCondition(input: {
    trackerId: string;
    rule: RuleName;
    priority: AlertPriority;
    openedAt: Date;
    openedFixId: string | null;
  }): Promise<ConditionRow> {
    const [row] = await this.sql<ConditionRow[]>`
      INSERT INTO trackers.conditions (tracker_id, rule, priority, opened_at, opened_fix_id)
      VALUES (${input.trackerId}, ${input.rule}, ${input.priority}, ${input.openedAt}, ${input.openedFixId})
      RETURNING *
    `;
    return row!;
  }

  async markAnnounced(conditionId: string, at: Date): Promise<void> {
    await this.sql`UPDATE trackers.conditions SET announced_at = ${at} WHERE id = ${conditionId}`;
  }

  async markReminded(conditionId: string, at: Date): Promise<void> {
    await this.sql`UPDATE trackers.conditions SET last_reminded_at = ${at} WHERE id = ${conditionId}`;
  }

  async closeCondition(conditionId: string, at: Date): Promise<void> {
    await this.sql`
      UPDATE trackers.conditions SET closed_at = ${at}
      WHERE id = ${conditionId} AND closed_at IS NULL
    `;
  }

  async listConditions(query: ConditionQuery): Promise<ConditionRow[]> {
    return this.sql<ConditionRow[]>`
      SELECT * FROM trackers.conditions
      ${query.openOnly ? this.sql`WHERE closed_at IS NULL` : this.sql``}
      ORDER BY opened_at DESC
      LIMIT ${query.limit}
    `;
  }
}
