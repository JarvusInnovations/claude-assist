/**
 * Filling gaps from vendor history (specs/modules/trackers.md).
 *
 * The poll sees one fix per tracker per pass. Where the provider has
 * `listHistory`, this task brings the fixes the poll did not see into the log:
 *
 *   - watched trackers only (a rules entry matches them), `missing` ones
 *     included, of providers that have `listHistory`;
 *   - each tracker asks from an hour before its `history_synced_through` up to
 *     now, or the last 30 days when it has none (the backfill);
 *   - its fixes are stored with `source: history`, no reporter, empty details,
 *     only where the time is new; its cursor moves in the same transaction.
 *
 * History raises nothing: this task has no condition engine and no notifier,
 * so it evaluates no rules and sends nothing. A history fix newer than the
 * tracker's newest becomes the newest, and the next poll evaluates the rules
 * as usual.
 *
 * One tracker failing leaves its cursor alone; the others still store and
 * advance. The task's heartbeat beats only on a run in which every tracker
 * asked answered. It never touches the poll or the poll's heartbeat.
 */

import type { FastifyBaseLogger } from 'fastify';
import { matchRule } from './rules.js';
import type { RulesSource } from './rules-file.js';
import type { TrackerStore } from './store.js';
import { TrackerProviderError, type TrackerProvider } from './types.js';

const HOUR_MS = 60 * 60 * 1000;
/** A run asks from this long before the cursor, so a fix the vendor learned late is still caught. */
export const HISTORY_OVERLAP_MS = HOUR_MS;
/** A tracker with no cursor asks this far back: the vendor keeps about 30 days. */
export const HISTORY_BACKFILL_MS = 30 * 24 * HOUR_MS;

export interface HistoryFailure {
  /** The module's own tracker id, never the vendor's. */
  trackerId: string;
  provider: string;
  kind: TrackerProviderError['kind'] | 'unknown';
  error: string;
}

export interface HistoryResult {
  /** Watched trackers asked. */
  asked: number;
  /** Trackers whose cursor moved. */
  synced: number;
  newFixes: number;
  failed: HistoryFailure[];
}

export class TrackerHistory {
  private running = false;

  constructor(
    private readonly providers: TrackerProvider[],
    private readonly store: TrackerStore,
    /** Decides which trackers are watched; null: nothing is. */
    private readonly rules: RulesSource | null,
    /** Beats the `trackers:history` heartbeat. Called only when no tracker failed. */
    private readonly beat: () => Promise<void>,
    private readonly log: FastifyBaseLogger
  ) {}

  /** True when some configured provider can answer history. */
  get available(): boolean {
    return this.providers.some((p) => typeof p.listHistory === 'function');
  }

  async runOnce(now = new Date()): Promise<HistoryResult | null> {
    if (this.running) {
      this.log.debug('Trackers: history run already in progress, skipping');
      return null;
    }
    this.running = true;
    try {
      return await this.run(now);
    } finally {
      this.running = false;
    }
  }

  private async run(now: Date): Promise<HistoryResult> {
    const result: HistoryResult = { asked: 0, synced: 0, newFixes: 0, failed: [] };
    const rules = this.rules ? await this.rules.current() : null;
    if (!rules) {
      await this.beat();
      return result;
    }
    const byId = new Map(this.providers.map((p) => [p.id, p]));
    const watched = (await this.store.listTrackers()).filter(
      (t) => matchRule(t, rules) !== null && typeof byId.get(t.provider)?.listHistory === 'function'
    );

    for (const tracker of watched) {
      const provider = byId.get(tracker.provider)!;
      const from = tracker.history_synced_through
        ? new Date(tracker.history_synced_through.getTime() - HISTORY_OVERLAP_MS)
        : new Date(now.getTime() - HISTORY_BACKFILL_MS);
      result.asked++;
      try {
        const fixes = await provider.listHistory!(tracker.provider_tracker_id, from, now);
        result.newFixes += await this.store.recordHistory(tracker.id, fixes, now, now);
        result.synced++;
      } catch (err) {
        const kind = err instanceof TrackerProviderError ? err.kind : 'unknown';
        const failure: HistoryFailure = { trackerId: tracker.id, provider: provider.id, kind, error: (err as Error).message };
        result.failed.push(failure);
        // `unavailable` (the account lacks the feature, or the vendor is
        // down) is said once per run, below; anything else per tracker.
        if (kind !== 'unavailable') {
          this.log.error(failure, 'Trackers: history failed for a tracker; its cursor is unchanged');
        }
      }
    }

    const unavailable = result.failed.filter((f) => f.kind === 'unavailable');
    if (unavailable.length > 0) {
      this.log.warn(
        { trackers: unavailable.length, provider: unavailable[0]!.provider, error: unavailable[0]!.error },
        'Trackers: vendor history unavailable; those cursors are unchanged'
      );
    }

    if (result.failed.length === 0) await this.beat();
    return result;
  }
}
