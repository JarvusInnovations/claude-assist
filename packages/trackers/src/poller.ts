/**
 * The poll — one pass, as the spec's five steps:
 *
 *   1. listTrackers() on each configured provider
 *   2. upsert each tracker, keeping last_polled_at
 *   3. insert a fix only when its fix time is new for that tracker, and learn
 *      the reporter id on a reporting device's own fix as an own reporter
 *   4. evaluate the rules for every watched tracker
 *   5. beat the heartbeat
 *
 * A failed poll writes no fixes, evaluates NO rules, and does not beat. "The
 * tracker went quiet" and "we stopped being able to ask" are different facts;
 * rules run only on answers the vendor actually gave, and the heartbeat's
 * staleness check is what reports a broken poller.
 *
 * Every provider is asked before anything is written, so one failing provider
 * fails the whole pass rather than leaving a half-written poll behind.
 */

import type { FastifyBaseLogger } from 'fastify';
import type { ConditionEngine, EvaluationSummary } from './conditions.js';
import type { RulesSource } from './rules-file.js';
import type { TrackerStore } from './store.js';
import { TrackerProviderError, type ProviderTracker, type TrackerProvider } from './types.js';

export type PollResult =
  | {
      ok: true;
      trackers: number;
      newFixes: number;
      missing: number;
      rules: EvaluationSummary | null;
    }
  | {
      ok: false;
      provider: string;
      kind: TrackerProviderError['kind'] | 'unknown';
      error: string;
    };

export class TrackerPoller {
  private running = false;

  constructor(
    private readonly providers: TrackerProvider[],
    private readonly store: TrackerStore,
    private readonly engine: ConditionEngine,
    /** null when no rules file is configured: poll and store, raise nothing. */
    private readonly rules: RulesSource | null,
    /** Beats the `trackers:poll` heartbeat. Called on success only. */
    private readonly beat: () => Promise<void>,
    private readonly log: FastifyBaseLogger
  ) {}

  async pollOnce(now = new Date()): Promise<PollResult | null> {
    if (this.running) {
      this.log.debug('Trackers: poll already in progress, skipping');
      return null;
    }
    this.running = true;
    try {
      return await this.pass(now);
    } finally {
      this.running = false;
    }
  }

  private async pass(now: Date): Promise<PollResult> {
    // 1. Ask every provider first. Nothing is written until all have answered.
    const answers: Array<{ provider: TrackerProvider; trackers: ProviderTracker[] }> = [];
    for (const provider of this.providers) {
      try {
        answers.push({ provider, trackers: await provider.listTrackers() });
      } catch (err) {
        const kind = err instanceof TrackerProviderError ? err.kind : 'unknown';
        const error = (err as Error).message;
        const line = { provider: provider.id, kind, error };
        if (kind === 'unavailable') {
          this.log.warn(line, 'Trackers: poll failed, vendor unavailable; no fixes, no rules, no heartbeat');
        } else {
          this.log.error(line, 'Trackers: poll failed; no fixes, no rules, no heartbeat');
        }
        return { ok: false, provider: provider.id, kind, error };
      }
    }

    // 2–3. Upsert trackers, insert new fixes, mark the ones no longer listed.
    let trackers = 0;
    let newFixes = 0;
    let missing = 0;
    for (const { provider, trackers: listed } of answers) {
      for (const t of listed) {
        const row = await this.store.upsertTracker(
          {
            provider: provider.id,
            providerTrackerId: t.providerTrackerId,
            name: t.name,
            kind: t.kind,
            isReporter: t.isReporter,
          },
          now
        );
        trackers++;
        if (t.lastFix) {
          const inserted = await this.store.insertFix(row.id, t.lastFix, now);
          if (inserted) newFixes++;
          // A reporting device's own fix carries its own reporter id: that id
          // is one of the owner's. Learned before the rules run, so this
          // poll's fixes are classed with it. Idempotent.
          if (t.isReporter && t.lastFix.reportedBy) {
            await this.store.learnOwnReporter(provider.id, t.lastFix.reportedBy, row.id, now);
          }
        }
      }
      missing += await this.store.markMissing(
        provider.id,
        listed.map((t) => t.providerTrackerId),
        now
      );
    }

    // 4. Rules, on the answers the vendor gave.
    let summary: EvaluationSummary | null = null;
    const rules = this.rules ? await this.rules.current() : null;
    if (rules) {
      summary = await this.engine.evaluate(await this.store.listTrackers(), rules, now);
    }

    // 5. Only a successful pass beats.
    await this.beat();

    return { ok: true, trackers, newFixes, missing, rules: summary };
  }
}
