/**
 * Conditions: open, remind, close — and the notification on each transition.
 *
 * Rules run per watched tracker after each SUCCESSFUL poll only. Each rule is
 * a condition that is open or closed for a tracker (trackers.conditions); a
 * notification goes out on the transition, never on every poll.
 *
 *   - Opening sends one notification at the rule's priority (`stale` →
 *     notice, `left-zone` → interrupt). Interrupts are earned once.
 *   - While open, a reminder goes out every `remindHours` (0 disables), always
 *     at `notice`.
 *   - Closing sends one `notice`, and only if the open had been announced.
 *   - A tracker that stops being watched (or loses its zone) has its open
 *     conditions closed silently: nothing happened to the tracker.
 *
 * Every message states what a fix is, never more: the tracker's name, the
 * rule, the last fix time and age, the accuracy, and a map link. Never
 * "stolen", never "safe".
 */

import type { FastifyBaseLogger } from 'fastify';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import type { TrackerStore } from './store.js';
import type { AlertPriority, ConditionRow, RuleName, Rules, TrackerRow } from './types.js';
import { fixAgeMs, formatAge, formatUtc, isStale, mapUrl, matchRule, zoneVerdict } from './rules.js';

/** Delivers one alert. Throws when delivery failed, so the announce is retried. */
export interface AlertSink {
  send(input: NotifyInput): Promise<void>;
}

export const RULE_PRIORITY: Record<RuleName, AlertPriority> = {
  stale: 'notice',
  'left-zone': 'interrupt',
};

const HOUR_MS = 60 * 60 * 1000;

/** What a rule wants for a tracker this poll. */
type Desired =
  | 'open' // the condition holds
  | 'closed' // the condition no longer holds: close with a notice if announced
  | 'keep' // no evidence either way (an uncertain fix, no fix): leave as is
  | 'off'; // the rule does not apply to this tracker any more: close silently

export interface EvaluationSummary {
  opened: number;
  closed: number;
  reminded: number;
  notified: number;
}

interface Context {
  now: Date;
  rules: Rules;
  zoneName: string | null;
}

export class ConditionEngine {
  constructor(
    private readonly store: TrackerStore,
    private readonly sink: AlertSink | null,
    private readonly log: FastifyBaseLogger
  ) {}

  async evaluate(trackers: TrackerRow[], rules: Rules, now: Date): Promise<EvaluationSummary> {
    const summary: EvaluationSummary = { opened: 0, closed: 0, reminded: 0, notified: 0 };

    for (const tracker of trackers) {
      const entry = matchRule(tracker, rules);

      // stale
      let stale: Desired = 'off';
      if (entry) {
        const hours = entry.staleHours ?? rules.defaults.staleHours;
        stale = isStale(tracker, hours, now) ? 'open' : 'closed';
      }
      await this.apply(tracker, 'stale', stale, { now, rules, zoneName: null }, summary);

      // left-zone
      let left: Desired = 'off';
      const zoneName = entry?.zone ?? null;
      const zone = zoneName ? rules.zones[zoneName] : undefined;
      if (zone) {
        if (tracker.last_fix_at && tracker.last_latitude !== null && tracker.last_longitude !== null) {
          const verdict = zoneVerdict(
            {
              latitude: tracker.last_latitude,
              longitude: tracker.last_longitude,
              accuracyMeters: tracker.last_accuracy_meters,
            },
            zone,
            rules.defaults.defaultAccuracyMeters
          );
          left = verdict === 'outside' ? 'open' : verdict === 'inside' ? 'closed' : 'keep';
        } else {
          left = 'keep';
        }
      }
      await this.apply(tracker, 'left-zone', left, { now, rules, zoneName }, summary);
    }
    return summary;
  }

  private async apply(
    tracker: TrackerRow,
    rule: RuleName,
    desired: Desired,
    ctx: Context,
    summary: EvaluationSummary
  ): Promise<void> {
    const open = await this.store.getOpenCondition(tracker.id, rule);

    if (!open) {
      if (desired !== 'open') return;
      const condition = await this.store.openCondition({
        trackerId: tracker.id,
        rule,
        priority: RULE_PRIORITY[rule],
        openedAt: ctx.now,
        openedFixId: tracker.last_fix_id,
      });
      summary.opened++;
      this.log.info({ tracker: tracker.id, rule }, 'Trackers: condition opened');
      if (await this.deliver(message('open', rule, tracker, condition, ctx), tracker, rule)) {
        await this.store.markAnnounced(condition.id, ctx.now);
        summary.notified++;
      }
      return;
    }

    if (desired === 'closed' || desired === 'off') {
      await this.store.closeCondition(open.id, ctx.now);
      summary.closed++;
      this.log.info({ tracker: tracker.id, rule, silent: desired === 'off' }, 'Trackers: condition closed');
      if (desired === 'closed' && open.announced_at) {
        if (await this.deliver(message('close', rule, tracker, open, ctx), tracker, rule)) summary.notified++;
      }
      return;
    }

    // Still open ('open' or 'keep').
    if (!open.announced_at) {
      // The opening notification never went out (no notifier at the time, or
      // delivery failed). Try again at the original priority.
      if (await this.deliver(message('open', rule, tracker, open, ctx), tracker, rule)) {
        await this.store.markAnnounced(open.id, ctx.now);
        summary.notified++;
      }
      return;
    }

    const remindHours = ctx.rules.defaults.remindHours;
    if (remindHours <= 0) return;
    const last = open.last_reminded_at ?? open.announced_at;
    if (ctx.now.getTime() - last.getTime() < remindHours * HOUR_MS) return;
    if (await this.deliver(message('remind', rule, tracker, open, ctx), tracker, rule)) {
      await this.store.markReminded(open.id, ctx.now);
      summary.reminded++;
      summary.notified++;
    }
  }

  private async deliver(input: NotifyInput, tracker: TrackerRow, rule: RuleName): Promise<boolean> {
    if (!this.sink) return false;
    try {
      await this.sink.send(input);
      return true;
    } catch (err) {
      this.log.warn({ err, tracker: tracker.id, rule }, 'Trackers: notification failed, will retry');
      return false;
    }
  }
}

// ── messages ──────────────────────────────────────────────────────────────

type Transition = 'open' | 'remind' | 'close';

/** Build the notification for a transition. Exported for tests. */
export function message(
  transition: Transition,
  rule: RuleName,
  tracker: TrackerRow,
  condition: Pick<ConditionRow, 'opened_fix_id' | 'priority'>,
  ctx: { now: Date; zoneName: string | null }
): NotifyInput {
  const priority: AlertPriority = transition === 'open' ? condition.priority : 'notice';
  const age = formatAge(fixAgeMs(tracker, ctx.now));
  const zone = ctx.zoneName ?? 'its zone';

  let title: string;
  if (rule === 'stale') {
    if (transition === 'open') title = `${tracker.name}: no new fix in ${age}`;
    else if (transition === 'remind') title = `${tracker.name}: still no new fix (${age})`;
    else
      title =
        tracker.last_fix_id !== condition.opened_fix_id
          ? `${tracker.name}: new fix`
          : `${tracker.name}: no longer past the stale threshold`;
  } else {
    if (transition === 'open') title = `${tracker.name}: last fix outside ${zone}`;
    else if (transition === 'remind') title = `${tracker.name}: last fix still outside ${zone}`;
    else title = `${tracker.name}: fix back inside ${zone}`;
  }

  const ruleLine = rule === 'stale' ? 'Rule: stale.' : `Rule: left-zone (${zone}).`;
  let body: string;
  let url: string | undefined;
  if (tracker.last_fix_at && tracker.last_latitude !== null && tracker.last_longitude !== null) {
    const accuracy =
      tracker.last_accuracy_meters === null ? 'unknown' : `±${Math.round(tracker.last_accuracy_meters)} m`;
    body = `${ruleLine} Last fix ${formatUtc(tracker.last_fix_at)}, ${age} ago, accuracy ${accuracy}.`;
    url = mapUrl({ latitude: tracker.last_latitude, longitude: tracker.last_longitude });
  } else {
    body = `${ruleLine} No fix since first seen ${formatUtc(tracker.first_seen_at)}, ${age} ago.`;
  }

  return { priority, title, body, ...(url ? { url, urlTitle: 'Map of last fix' } : {}) };
}
