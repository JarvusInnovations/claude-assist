/**
 * In-memory TrackerStore — the seam the poller and rules tests drive.
 *
 * It reproduces the invariants the migration enforces, because the module's
 * behaviour depends on them: fixes are unique on (tracker, fix time), the
 * denormalized newest fix only moves forward, and at most one condition per
 * (tracker, rule) is open.
 */

import { randomUUID } from 'node:crypto';
import { distinctByTime, type ConditionQuery, type FixQuery, type TrackerStore, type UpsertTrackerInput } from './store.js';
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

export class MemoryTrackerStore implements TrackerStore {
  readonly trackers: TrackerRow[] = [];
  readonly fixes: FixRow[] = [];
  readonly conditions: ConditionRow[] = [];
  readonly ownReporters: OwnReporterRow[] = [];
  readonly locationAskRows: LocationAskRow[] = [];
  readonly clientIds = new Map<string, string>();

  async ensureClientId(provider: string, mint: () => string): Promise<string> {
    if (!this.clientIds.has(provider)) this.clientIds.set(provider, mint());
    return this.clientIds.get(provider)!;
  }

  async upsertTracker(input: UpsertTrackerInput, polledAt: Date): Promise<TrackerRow> {
    const existing = this.trackers.find(
      (t) => t.provider === input.provider && t.provider_tracker_id === input.providerTrackerId
    );
    if (existing) {
      existing.name = input.name;
      existing.kind = input.kind;
      existing.is_reporter = input.isReporter;
      existing.last_polled_at = polledAt;
      existing.missing_since = null;
      return { ...existing };
    }
    const row: TrackerRow = {
      id: randomUUID(),
      provider: input.provider,
      provider_tracker_id: input.providerTrackerId,
      name: input.name,
      kind: input.kind,
      is_reporter: input.isReporter,
      first_seen_at: polledAt,
      last_polled_at: polledAt,
      missing_since: null,
      last_fix_id: null,
      last_fix_at: null,
      last_latitude: null,
      last_longitude: null,
      last_accuracy_meters: null,
      last_reported_by: null,
      history_synced_through: null,
    };
    this.trackers.push(row);
    return { ...row };
  }

  async insertFix(
    trackerId: string,
    fix: ProviderFix,
    observedAt: Date
  ): Promise<FixRow | null> {
    const existing = this.fixes.find((f) => f.tracker_id === trackerId && f.fix_at.getTime() === fix.at.getTime());
    if (existing && existing.source === 'poll') return null;
    let row: FixRow;
    if (existing) {
      // A fix history stored first: the poll's report replaces it (it has the reporter).
      existing.latitude = fix.latitude;
      existing.longitude = fix.longitude;
      existing.accuracy_meters = fix.accuracyMeters;
      existing.reported_by = fix.reportedBy;
      existing.source = 'poll';
      existing.details = { ...fix.details };
      row = existing;
    } else {
      row = {
        id: randomUUID(),
        tracker_id: trackerId,
        fix_at: fix.at,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy_meters: fix.accuracyMeters,
        reported_by: fix.reportedBy,
        source: 'poll',
        observed_at: observedAt,
        details: { ...fix.details },
      };
      this.fixes.push(row);
    }
    const tracker = this.trackers.find((t) => t.id === trackerId);
    if (tracker && (tracker.last_fix_at === null || tracker.last_fix_at < row.fix_at || tracker.last_fix_id === row.id)) {
      this.setNewest(tracker, row);
    }
    return { ...row, details: { ...row.details } };
  }

  async recordHistory(trackerId: string, fixes: ProviderFix[], syncedThrough: Date, observedAt: Date): Promise<number> {
    const tracker = this.trackers.find((t) => t.id === trackerId);
    let inserted = 0;
    let newest: FixRow | null = null;
    for (const fix of distinctByTime(fixes)) {
      if (this.fixes.some((f) => f.tracker_id === trackerId && f.fix_at.getTime() === fix.at.getTime())) continue;
      const row: FixRow = {
        id: randomUUID(),
        tracker_id: trackerId,
        fix_at: fix.at,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy_meters: fix.accuracyMeters,
        reported_by: null,
        source: 'history',
        observed_at: observedAt,
        details: {},
      };
      this.fixes.push(row);
      inserted++;
      if (!newest || row.fix_at > newest.fix_at) newest = row;
    }
    if (tracker) {
      if (newest && (tracker.last_fix_at === null || tracker.last_fix_at < newest.fix_at)) {
        this.setNewest(tracker, newest);
      }
      tracker.history_synced_through = syncedThrough;
    }
    return inserted;
  }

  private setNewest(tracker: TrackerRow, row: FixRow): void {
    tracker.last_fix_id = row.id;
    tracker.last_fix_at = row.fix_at;
    tracker.last_latitude = row.latitude;
    tracker.last_longitude = row.longitude;
    tracker.last_accuracy_meters = row.accuracy_meters;
    tracker.last_reported_by = row.reported_by;
  }

  async markMissing(provider: string, seenIds: string[], at: Date): Promise<number> {
    let n = 0;
    for (const t of this.trackers) {
      if (t.provider === provider && t.missing_since === null && !seenIds.includes(t.provider_tracker_id)) {
        t.missing_since = at;
        n++;
      }
    }
    return n;
  }

  async listTrackers(): Promise<TrackerRow[]> {
    return [...this.trackers]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map((t) => ({ ...t }));
  }

  async getTracker(id: string): Promise<TrackerRow | null> {
    const t = this.trackers.find((row) => row.id === id);
    return t ? { ...t } : null;
  }

  async listFixes(trackerId: string, query: FixQuery): Promise<FixRow[]> {
    return this.fixes
      .filter(
        (f) =>
          f.tracker_id === trackerId &&
          (!query.since || f.fix_at >= query.since) &&
          (!query.until || f.fix_at <= query.until)
      )
      .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime())
      .slice(0, query.limit)
      .map((f) => ({ ...f, details: { ...f.details } }));
  }

  async getFix(id: string): Promise<FixRow | null> {
    const f = this.fixes.find((row) => row.id === id);
    return f ? { ...f, details: { ...f.details } } : null;
  }

  async oldestPolledFix(trackerId: string): Promise<FixRow | null> {
    const mine = this.fixes
      .filter((f) => f.tracker_id === trackerId && f.source === 'poll')
      .sort((a, b) => a.fix_at.getTime() - b.fix_at.getTime());
    return mine[0] ? { ...mine[0], details: { ...mine[0].details } } : null;
  }

  async newestFixFrom(trackerId: string, reporterIds: string[]): Promise<FixRow | null> {
    const mine = this.fixes
      .filter((f) => f.tracker_id === trackerId && f.reported_by !== null && reporterIds.includes(f.reported_by))
      .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime());
    return mine[0] ? { ...mine[0], details: { ...mine[0].details } } : null;
  }

  async newestFixesFrom(trackerId: string, reporterIds: string[], limit: number): Promise<FixRow[]> {
    if (limit < 1) return [];
    return this.fixes
      .filter((f) => f.tracker_id === trackerId && f.reported_by !== null && reporterIds.includes(f.reported_by))
      .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime())
      .slice(0, limit)
      .map((f) => ({ ...f, details: { ...f.details } }));
  }

  async newestPolledFixes(trackerId: string, limit: number): Promise<FixRow[]> {
    if (limit < 1) return [];
    return this.fixes
      .filter((f) => f.tracker_id === trackerId && f.source === 'poll')
      .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime())
      .slice(0, limit)
      .map((f) => ({ ...f, details: { ...f.details } }));
  }

  async fixesOfTrackersBetween(trackerIds: string[], from: Date, to: Date): Promise<FixRow[]> {
    if (trackerIds.length === 0) return [];
    return this.fixes
      .filter((f) => trackerIds.includes(f.tracker_id) && f.fix_at >= from && f.fix_at <= to)
      .sort((a, b) => a.fix_at.getTime() - b.fix_at.getTime())
      .map((f) => ({ ...f, details: { ...f.details } }));
  }

  async recentFixes(since: Date, perTrackerLimit: number): Promise<FixRow[]> {
    const out: FixRow[] = [];
    for (const t of this.trackers) {
      out.push(
        ...this.fixes
          .filter((f) => f.tracker_id === t.id && f.fix_at >= since)
          .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime())
          .slice(0, perTrackerLimit)
          .map((f) => ({ ...f, details: { ...f.details } }))
      );
    }
    return out;
  }

  async learnOwnReporter(provider: string, reporterId: string, trackerId: string, at: Date): Promise<boolean> {
    if (this.ownReporters.some((r) => r.provider === provider && r.reporter_id === reporterId)) return false;
    this.ownReporters.push({ provider, reporter_id: reporterId, tracker_id: trackerId, first_seen_at: at });
    return true;
  }

  async listOwnReporters(): Promise<OwnReporterRow[]> {
    return this.ownReporters.map((r) => ({ ...r }));
  }

  async locationAsks(fixId: string): Promise<LocationAskRow[]> {
    return this.locationAskRows
      .filter((a) => a.fix_id === fixId)
      .sort((a, b) => a.asked_at.getTime() - b.asked_at.getTime() || a.request_id.localeCompare(b.request_id))
      .map((a) => ({ ...a }));
  }

  async recordLocationAsks(fixId: string, requestIds: string[], at: Date): Promise<void> {
    for (const requestId of requestIds) {
      if (this.locationAskRows.some((a) => a.fix_id === fixId && a.request_id === requestId)) continue;
      this.locationAskRows.push({ fix_id: fixId, request_id: requestId, asked_at: at });
    }
  }

  async fixIdsForLocationRequest(requestId: string): Promise<string[]> {
    return this.locationAskRows.filter((a) => a.request_id === requestId).map((a) => a.fix_id);
  }

  async getOpenCondition(trackerId: string, rule: RuleName): Promise<ConditionRow | null> {
    const c = this.conditions.find((row) => row.tracker_id === trackerId && row.rule === rule && !row.closed_at);
    return c ? { ...c } : null;
  }

  async openCondition(input: {
    trackerId: string;
    rule: RuleName;
    priority: AlertPriority;
    openedAt: Date;
    openedFixId: string | null;
    decision?: Record<string, unknown> | null;
  }): Promise<ConditionRow> {
    if (await this.getOpenCondition(input.trackerId, input.rule)) {
      throw new Error('duplicate key value violates unique constraint "idx_trackers_conditions_open"');
    }
    const row: ConditionRow = {
      id: randomUUID(),
      tracker_id: input.trackerId,
      rule: input.rule,
      priority: input.priority,
      opened_at: input.openedAt,
      opened_fix_id: input.openedFixId,
      announced_at: null,
      announced_fix_id: null,
      last_reminded_at: null,
      closed_at: null,
      decision: input.decision ?? null,
    };
    this.conditions.push(row);
    return { ...row };
  }

  private condition(id: string): ConditionRow {
    const c = this.conditions.find((row) => row.id === id);
    if (!c) throw new Error(`no condition ${id}`);
    return c;
  }

  async markAnnounced(conditionId: string, at: Date, fixId?: string | null): Promise<void> {
    const c = this.condition(conditionId);
    c.announced_at = at;
    if (fixId !== undefined) c.announced_fix_id = fixId;
  }

  async markFixAnnounced(conditionId: string, fixId: string | null): Promise<void> {
    this.condition(conditionId).announced_fix_id = fixId;
  }

  async markReminded(conditionId: string, at: Date): Promise<void> {
    this.condition(conditionId).last_reminded_at = at;
  }

  async closeCondition(conditionId: string, at: Date): Promise<void> {
    const c = this.condition(conditionId);
    if (!c.closed_at) c.closed_at = at;
  }

  async listConditions(query: ConditionQuery): Promise<ConditionRow[]> {
    return this.conditions
      .filter((c) => !query.openOnly || !c.closed_at)
      .sort((a, b) => b.opened_at.getTime() - a.opened_at.getTime())
      .slice(0, query.limit)
      .map((c) => ({ ...c }));
  }
}
