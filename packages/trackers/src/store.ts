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
  LocationAskRow,
  OwnReporterRow,
  ProviderFix,
  RuleName,
  TrackerRow,
} from './types.js';

export interface UpsertTrackerInput {
  provider: string;
  providerTrackerId: string;
  name: string;
  kind: string | null;
  isReporter: boolean;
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
   * Insert a polled fix unless one with the same fix time exists for the
   * tracker. Returns the new row, or null when the fix was already stored. A
   * new fix newer than the tracker's newest becomes its denormalized newest
   * fix.
   *
   * The one exception to "already stored": a fix history brought in first is
   * replaced by the poll's report of it (same row id, `source: poll`), because
   * the poll's carries the reporter. The row is returned as if new.
   */
  insertFix(trackerId: string, fix: ProviderFix, observedAt: Date): Promise<FixRow | null>;

  /**
   * Store what one history run fetched for one tracker, and move its cursor
   * to `syncedThrough`, in one transaction. Each fix is inserted with
   * `source: history`, no reporter and empty details, only when its time is
   * new for the tracker; a stored fix is left as it is. A history fix newer
   * than the tracker's newest becomes the denormalized newest; an older one
   * does not. Returns how many fixes were new.
   */
  recordHistory(trackerId: string, fixes: ProviderFix[], syncedThrough: Date, observedAt: Date): Promise<number>;

  /** Mark every tracker of `provider` not in `seenIds` as missing (if not already). */
  markMissing(provider: string, seenIds: string[], at: Date): Promise<number>;

  listTrackers(): Promise<TrackerRow[]>;
  getTracker(id: string): Promise<TrackerRow | null>;
  listFixes(trackerId: string, query: FixQuery): Promise<FixRow[]>;
  getFix(id: string): Promise<FixRow | null>;
  /**
   * The tracker's oldest fix stored by the poll: the stranger-ping anchor when
   * no own fix is on record. A history fix is never an anchor.
   */
  oldestPolledFix(trackerId: string): Promise<FixRow | null>;
  /** The tracker's newest fix reported by one of `reporterIds`; null when none is given or none matches. */
  newestFixFrom(trackerId: string, reporterIds: string[]): Promise<FixRow | null>;
  /**
   * The tracker's newest `limit` fixes reported by one of `reporterIds`,
   * newest first: what the stranger-ping anchor is built from. Empty when none
   * is given or none matches.
   */
  newestFixesFrom(trackerId: string, reporterIds: string[], limit: number): Promise<FixRow[]>;
  /**
   * The tracker's newest `limit` fixes stored by the poll (`source: poll`),
   * newest first: the run that closes an open stranger-ping when it is back at
   * its anchor. History fixes are skipped.
   */
  newestPolledFixes(trackerId: string, limit: number): Promise<FixRow[]>;
  /**
   * Every stored fix of the given trackers with `from <= fix_at <= to`, any
   * source, oldest first: the owner's phones' positions around an other fix,
   * for the stranger-ping with-owner test. Empty when no tracker is given.
   */
  fixesOfTrackersBetween(trackerIds: string[], from: Date, to: Date): Promise<FixRow[]>;
  /**
   * Every tracker's fixes with `fix_at >= since`, any source, at most
   * `perTrackerLimit` per tracker (its newest), newest first within each
   * tracker: what the motion route reads, in one query.
   */
  recentFixes(since: Date, perTrackerLimit: number): Promise<FixRow[]>;

  /**
   * Remember a reporter id seen on a reporting device's own fix. Idempotent on
   * (provider, reporter id): the first sighting is kept. True when it was new.
   */
  learnOwnReporter(provider: string, reporterId: string, trackerId: string, at: Date): Promise<boolean>;
  listOwnReporters(): Promise<OwnReporterRow[]>;

  /** The location requests made before alarming on this fix, oldest first. */
  locationAsks(fixId: string): Promise<LocationAskRow[]>;
  /** Keep the requests made for a fix. Idempotent on (fix, request). */
  recordLocationAsks(fixId: string, requestIds: string[], at: Date): Promise<void>;
  /** The fixes a location request was made for. */
  fixIdsForLocationRequest(requestId: string): Promise<string[]>;

  getOpenCondition(trackerId: string, rule: RuleName): Promise<ConditionRow | null>;
  openCondition(input: {
    trackerId: string;
    rule: RuleName;
    priority: AlertPriority;
    openedAt: Date;
    openedFixId: string | null;
    /** The inputs it opened on (stranger-ping). */
    decision?: Record<string, unknown> | null;
  }): Promise<ConditionRow>;
  /** An announcement went out at `at`, about `fixId` when given. */
  markAnnounced(conditionId: string, at: Date, fixId?: string | null): Promise<void>;
  /** Set the fix the condition counts as announced, without claiming a notification went out. */
  markFixAnnounced(conditionId: string, fixId: string | null): Promise<void>;
  markReminded(conditionId: string, at: Date): Promise<void>;
  closeCondition(conditionId: string, at: Date): Promise<void>;
  listConditions(query: ConditionQuery): Promise<ConditionRow[]>;
}

/** postgres.js may hand JSONB back as a string; `details` is always an object. */
function parseDetails(value: unknown): Record<string, unknown> {
  let v = value;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      return {};
    }
  }
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** A condition as read: `decision` parsed, null when absent or not an object. */
function toConditionRow(row: ConditionRow): ConditionRow {
  const raw = (row as { decision?: unknown }).decision;
  return { ...row, decision: raw === null || raw === undefined ? null : parseDetails(raw) };
}

function toFixRow(row: FixRow): FixRow {
  return { ...row, details: parseDetails(row.details) };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** History rows per INSERT. */
const HISTORY_CHUNK = 1000;

/** One fix per time, the first given kept. */
export function distinctByTime(fixes: ProviderFix[]): ProviderFix[] {
  const seen = new Set<number>();
  const out: ProviderFix[] = [];
  for (const f of fixes) {
    const t = f.at.getTime();
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(f);
  }
  return out;
}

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
        (provider, provider_tracker_id, name, kind, is_reporter, first_seen_at, last_polled_at)
      VALUES (${input.provider}, ${input.providerTrackerId}, ${input.name}, ${input.kind},
              ${input.isReporter}, ${polledAt}, ${polledAt})
      ON CONFLICT (provider, provider_tracker_id) DO UPDATE SET
        name = EXCLUDED.name,
        kind = EXCLUDED.kind,
        is_reporter = EXCLUDED.is_reporter,
        last_polled_at = EXCLUDED.last_polled_at,
        missing_since = NULL
      RETURNING *
    `;
    return row!;
  }

  async insertFix(
    trackerId: string,
    fix: ProviderFix,
    observedAt: Date
  ): Promise<FixRow | null> {
    return this.sql.begin(async (rawTx) => {
      // postgres.js's TransactionSql type drops the tagged-template call
      // signature even though it is present at runtime (same cast as siblings).
      const tx = rawTx as unknown as postgres.Sql;
      // A conflicting poll row is left alone; a conflicting history row is
      // replaced by the poll's report, which has the reporter.
      const [row] = await tx<FixRow[]>`
        INSERT INTO trackers.fixes
          (tracker_id, fix_at, latitude, longitude, accuracy_meters, reported_by, source, observed_at, details)
        VALUES (${trackerId}, ${fix.at}, ${fix.latitude}, ${fix.longitude},
                ${fix.accuracyMeters}, ${fix.reportedBy}, 'poll', ${observedAt},
                ${tx.json(fix.details as postgres.JSONValue)})
        ON CONFLICT (tracker_id, fix_at) DO UPDATE SET
          latitude = EXCLUDED.latitude,
          longitude = EXCLUDED.longitude,
          accuracy_meters = EXCLUDED.accuracy_meters,
          reported_by = EXCLUDED.reported_by,
          source = 'poll',
          details = EXCLUDED.details
        WHERE trackers.fixes.source = 'history'
        RETURNING *
      `;
      if (!row) return null;
      await tx`
        UPDATE trackers.trackers SET
          last_fix_id = ${row.id},
          last_fix_at = ${row.fix_at},
          last_latitude = ${row.latitude},
          last_longitude = ${row.longitude},
          last_accuracy_meters = ${row.accuracy_meters},
          last_reported_by = ${row.reported_by}
        WHERE id = ${trackerId}
          AND (last_fix_at IS NULL OR last_fix_at < ${row.fix_at} OR last_fix_id = ${row.id})
      `;
      return toFixRow(row);
    }) as Promise<FixRow | null>;
  }

  async recordHistory(
    trackerId: string,
    fixes: ProviderFix[],
    syncedThrough: Date,
    observedAt: Date
  ): Promise<number> {
    const distinct = distinctByTime(fixes);
    return this.sql.begin(async (rawTx) => {
      const tx = rawTx as unknown as postgres.Sql;
      let inserted = 0;
      let newest: FixRow | null = null;
      for (let i = 0; i < distinct.length; i += HISTORY_CHUNK) {
        const chunk = distinct.slice(i, i + HISTORY_CHUNK);
        const rows = await tx<FixRow[]>`
          INSERT INTO trackers.fixes
            (tracker_id, fix_at, latitude, longitude, accuracy_meters, reported_by, source, observed_at, details)
          SELECT ${trackerId}, u.fix_at, u.latitude, u.longitude, u.accuracy_meters,
                 NULL, 'history', ${observedAt}, '{}'::jsonb
            FROM unnest(
                   ${chunk.map((f) => f.at.toISOString())}::timestamptz[],
                   ${chunk.map((f) => f.latitude)}::float8[],
                   ${chunk.map((f) => f.longitude)}::float8[],
                   ${chunk.map((f) => f.accuracyMeters)}::float8[]
                 ) AS u(fix_at, latitude, longitude, accuracy_meters)
          ON CONFLICT (tracker_id, fix_at) DO NOTHING
          RETURNING *
        `;
        inserted += rows.length;
        for (const row of rows) {
          if (!newest || row.fix_at > newest.fix_at) newest = row;
        }
      }
      if (newest) {
        await tx`
          UPDATE trackers.trackers SET
            last_fix_id = ${newest.id},
            last_fix_at = ${newest.fix_at},
            last_latitude = ${newest.latitude},
            last_longitude = ${newest.longitude},
            last_accuracy_meters = ${newest.accuracy_meters},
            last_reported_by = NULL
          WHERE id = ${trackerId}
            AND (last_fix_at IS NULL OR last_fix_at < ${newest.fix_at})
        `;
      }
      await tx`UPDATE trackers.trackers SET history_synced_through = ${syncedThrough} WHERE id = ${trackerId}`;
      return inserted;
    }) as Promise<number>;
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
      SELECT * FROM trackers.trackers ORDER BY name, id
    `;
  }

  async getTracker(id: string): Promise<TrackerRow | null> {
    const [row] = await this.sql<TrackerRow[]>`
      SELECT * FROM trackers.trackers WHERE id = ${id}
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
    return rows.map(toFixRow);
  }

  async getFix(id: string): Promise<FixRow | null> {
    const [row] = await this.sql<FixRow[]>`SELECT * FROM trackers.fixes WHERE id = ${id}`;
    return row ? toFixRow(row) : null;
  }

  async oldestPolledFix(trackerId: string): Promise<FixRow | null> {
    const [row] = await this.sql<FixRow[]>`
      SELECT * FROM trackers.fixes
      WHERE tracker_id = ${trackerId} AND source = 'poll'
      ORDER BY fix_at ASC LIMIT 1
    `;
    return row ? toFixRow(row) : null;
  }

  async newestFixFrom(trackerId: string, reporterIds: string[]): Promise<FixRow | null> {
    if (reporterIds.length === 0) return null;
    const [row] = await this.sql<FixRow[]>`
      SELECT * FROM trackers.fixes
      WHERE tracker_id = ${trackerId} AND reported_by = ANY(${reporterIds}::text[])
      ORDER BY fix_at DESC LIMIT 1
    `;
    return row ? toFixRow(row) : null;
  }

  async newestFixesFrom(trackerId: string, reporterIds: string[], limit: number): Promise<FixRow[]> {
    if (reporterIds.length === 0 || limit < 1) return [];
    const rows = await this.sql<FixRow[]>`
      SELECT * FROM trackers.fixes
      WHERE tracker_id = ${trackerId} AND reported_by = ANY(${reporterIds}::text[])
      ORDER BY fix_at DESC LIMIT ${limit}
    `;
    return rows.map(toFixRow);
  }

  async newestPolledFixes(trackerId: string, limit: number): Promise<FixRow[]> {
    if (limit < 1) return [];
    const rows = await this.sql<FixRow[]>`
      SELECT * FROM trackers.fixes
      WHERE tracker_id = ${trackerId} AND source = 'poll'
      ORDER BY fix_at DESC LIMIT ${limit}
    `;
    return rows.map(toFixRow);
  }

  async fixesOfTrackersBetween(trackerIds: string[], from: Date, to: Date): Promise<FixRow[]> {
    if (trackerIds.length === 0) return [];
    const rows = await this.sql<FixRow[]>`
      SELECT * FROM trackers.fixes
      WHERE tracker_id = ANY(${trackerIds}::uuid[])
        AND fix_at >= ${from} AND fix_at <= ${to}
      ORDER BY fix_at ASC
    `;
    return rows.map(toFixRow);
  }

  async recentFixes(since: Date, perTrackerLimit: number): Promise<FixRow[]> {
    // LATERAL per tracker, so each read is a range on the (tracker_id, fix_at) index.
    const rows = await this.sql<FixRow[]>`
      SELECT f.* FROM trackers.trackers t
      CROSS JOIN LATERAL (
        SELECT * FROM trackers.fixes
        WHERE tracker_id = t.id AND fix_at >= ${since}
        ORDER BY fix_at DESC
        LIMIT ${perTrackerLimit}
      ) f
      ORDER BY f.tracker_id, f.fix_at DESC
    `;
    return rows.map(toFixRow);
  }

  async learnOwnReporter(provider: string, reporterId: string, trackerId: string, at: Date): Promise<boolean> {
    const result = await this.sql`
      INSERT INTO trackers.own_reporters (provider, reporter_id, tracker_id, first_seen_at)
      VALUES (${provider}, ${reporterId}, ${trackerId}, ${at})
      ON CONFLICT (provider, reporter_id) DO NOTHING
    `;
    return result.count > 0;
  }

  async listOwnReporters(): Promise<OwnReporterRow[]> {
    return this.sql<OwnReporterRow[]>`
      SELECT provider, reporter_id, tracker_id, first_seen_at
      FROM trackers.own_reporters ORDER BY provider, reporter_id
    `;
  }

  async locationAsks(fixId: string): Promise<LocationAskRow[]> {
    return this.sql<LocationAskRow[]>`
      SELECT fix_id, request_id, asked_at FROM trackers.location_asks
      WHERE fix_id = ${fixId} ORDER BY asked_at, request_id
    `;
  }

  async recordLocationAsks(fixId: string, requestIds: string[], at: Date): Promise<void> {
    if (requestIds.length === 0) return;
    await this.sql`
      INSERT INTO trackers.location_asks (fix_id, request_id, asked_at)
      SELECT ${fixId}, r, ${at} FROM unnest(${requestIds}::uuid[]) AS r
      ON CONFLICT (fix_id, request_id) DO NOTHING
    `;
  }

  async fixIdsForLocationRequest(requestId: string): Promise<string[]> {
    if (!UUID_RE.test(requestId)) return [];
    const rows = await this.sql<{ fix_id: string }[]>`
      SELECT fix_id FROM trackers.location_asks WHERE request_id = ${requestId}
    `;
    return rows.map((r) => r.fix_id);
  }

  async getOpenCondition(trackerId: string, rule: RuleName): Promise<ConditionRow | null> {
    const [row] = await this.sql<ConditionRow[]>`
      SELECT * FROM trackers.conditions
      WHERE tracker_id = ${trackerId} AND rule = ${rule} AND closed_at IS NULL
    `;
    return row ? toConditionRow(row) : null;
  }

  async openCondition(input: {
    trackerId: string;
    rule: RuleName;
    priority: AlertPriority;
    openedAt: Date;
    openedFixId: string | null;
    decision?: Record<string, unknown> | null;
  }): Promise<ConditionRow> {
    const decision = input.decision ? this.sql.json(input.decision as postgres.JSONValue) : null;
    const [row] = await this.sql<ConditionRow[]>`
      INSERT INTO trackers.conditions (tracker_id, rule, priority, opened_at, opened_fix_id, decision)
      VALUES (${input.trackerId}, ${input.rule}, ${input.priority}, ${input.openedAt}, ${input.openedFixId}, ${decision})
      RETURNING *
    `;
    return toConditionRow(row!);
  }

  async markAnnounced(conditionId: string, at: Date, fixId?: string | null): Promise<void> {
    if (fixId === undefined) {
      await this.sql`UPDATE trackers.conditions SET announced_at = ${at} WHERE id = ${conditionId}`;
    } else {
      await this.sql`
        UPDATE trackers.conditions SET announced_at = ${at}, announced_fix_id = ${fixId}
        WHERE id = ${conditionId}
      `;
    }
  }

  async markFixAnnounced(conditionId: string, fixId: string | null): Promise<void> {
    await this.sql`UPDATE trackers.conditions SET announced_fix_id = ${fixId} WHERE id = ${conditionId}`;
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
    const rows = await this.sql<ConditionRow[]>`
      SELECT * FROM trackers.conditions
      ${query.openOnly ? this.sql`WHERE closed_at IS NULL` : this.sql``}
      ORDER BY opened_at DESC
      LIMIT ${query.limit}
    `;
    return rows.map(toConditionRow);
  }
}
