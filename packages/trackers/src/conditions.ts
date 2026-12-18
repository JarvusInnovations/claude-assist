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
 *   - `stranger-ping` (the "it is somewhere I did not leave it" alarm) opens
 *     when the newest fix is an OTHER fix farther from the anchor (the
 *     component-wise median of the newest `anchorFixes` own fixes that are not
 *     weak trailing, else the oldest polled fix) than its bound (bound.ts: set
 *     by its signal, accuracy and report lag, at most `ceilingMeters`) plus
 *     the anchor's radius. It closes on an own fix, or when the newest
 *     `closeFixes` polled fixes are all within their bounds plus the radius
 *     of the anchor and the newest of them is an other fix: it
 *     is back where it was left. That test runs on every evaluation while it is
 *     open, so one already open closes on the next poll. A history fix has no
 *     reporter, so it never opens or closes one, it is skipped when counting
 *     that run, and it is never the anchor. While open, an other fix farther
 *     than `ceilingMeters` from the fix last announced is announced again at
 *     notice: the thing is moving, and the open already earned the interrupt.
 *   - The newest own fix: an other fix that would open is first tested against
 *     the tracker's newest own fix that is not weak trailing, when it is no
 *     more than `newestOwnMinutes` older than the fix, with the anchor's
 *     radius. Within it, nothing opens: the median lags a tracker that has
 *     just moved with its owner. It never closes or holds anything.
 *   - With the owner (with-owner.ts): before stranger-ping opens or
 *     re-announces on an other fix, one of the owner's phones with a stored
 *     position plausibly next to that fix keeps it quiet, and closes one that
 *     is open. The travel allowed scales with the phone's own speed around
 *     its position for the first `withOwnerSpeedSeconds` of the gap. When
 *     none is, but a phone was live just before the fix, opening and
 *     re-announcing wait up to `withOwnerHoldMinutes` for a fresher phone
 *     position. The owner's phones are the provider's reporting devices plus,
 *     when the location module is present, every device registered there.
 *   - Asking first: when the test fails on a fix that would open or
 *     re-announce, the module asks the location module's devices for a fresh
 *     position, once per fix (trackers.location_asks), and holds while a
 *     request is pending. An answer that passes the test keeps it quiet; an
 *     answer that does not opens at once, with no vendor hold; no answer at
 *     all leaves the hold as it was, on the vendor's reporting devices.
 *   - One push per event: within one evaluation, the stranger-ping pushes for
 *     an open or a move are gathered, and those whose fixes are the same
 *     moment in the same place (groupPushEvents) go out as one push naming
 *     every tracker, at the highest priority among them (groupMessage).
 *     Conditions still open and announce per tracker.
 *   - `missing: true` on an entry marks a thing known to be gone. Its only
 *     alert is one interrupt per new fix. No stale, left-zone or stranger-ping
 *     is evaluated for it (any open one closes silently), and it never reminds.
 *
 * Every message states what a fix is, never more: the tracker's name, the
 * rule, the last fix time and age, the accuracy, and a map link. Never
 * "stolen", never "safe".
 */

import type { FastifyBaseLogger } from 'fastify';
import type { LocationDevice, LocationRequest, LocationService, NotifyInput } from '@jarvus/claude-assist-core';
import type { TrackerStore } from './store.js';
import type { AlertPriority, ConditionRow, FixRow, RuleName, Rules, TrackerRow } from './types.js';
import {
  fixAgeMs,
  formatAge,
  formatUtc,
  haversineMeters,
  isStale,
  mapUrl,
  matchRule,
  zoneVerdict,
  type Point,
} from './rules.js';
import { classifyReporter, ownIdsFor, ownReporterIndex, type OwnReporters } from './reporters.js';
import { anchorRadiusMeters, ceilingFor, fixBoundMeters, fixReach } from './bound.js';
import { isWeakTrailingOwnFix, weakFixSettings, type WeakFixSettings } from './weak-fix.js';
import {
  ownerPhones,
  PHONE_SPEED_NEIGHBOR_MS,
  withOwnerAllowance,
  withOwnerSettings,
  withOwnerVerdict,
  type OwnerPhone,
  type PhonePosition,
  type WithOwnerSettings,
  type WithOwnerVerdict,
} from './with-owner.js';

/** Delivers one alert. Throws when delivery failed, so the announce is retried. */
export interface AlertSink {
  send(input: NotifyInput): Promise<void>;
}

export const RULE_PRIORITY: Record<RuleName, AlertPriority> = {
  stale: 'notice',
  'left-zone': 'interrupt',
  'stranger-ping': 'interrupt',
  missing: 'interrupt',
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

/** What a stranger-ping message says about the anchor. */
export interface AnchorInfo {
  distanceMeters: number;
  /** The bound the fix was tested against (bound.ts), when it was. */
  boundMeters?: number;
  /** How far the fix was moved for the reporting phone's motion before the test (bound.ts, fixReach). */
  movedMeters?: number;
  /** How far the tracker may be from the anchor point (bound.ts, anchorRadiusMeters). */
  radiusMeters: number;
  /**
   * `own`: the median of the newest own fixes; `oldest`: no own fix on record,
   * the oldest stored fix.
   */
  kind: 'own' | 'oldest';
  /** The newest own fix's time, or the oldest stored fix's. */
  at: Date;
  /** How many own fixes the median was taken over; 1 for the oldest stored fix. */
  fixes?: number;
}

/** Why a stranger-ping closed when it was not an own fix: the newest fixes are back at the anchor. */
export interface BackAtAnchor {
  /** How many newest polled fixes were within their bounds. */
  fixes: number;
  /** The largest bound plus the anchor's radius among the other fixes in that run. */
  boundMeters: number;
}

/** Why a stranger-ping closed: the newest fix was next to one of the owner's phones. */
export interface WithOwnerClose {
  distanceMeters: number;
  /** Seconds between the phone position and the fix; `phoneAfter` says which came first. */
  dtSeconds: number;
  phoneAfter: boolean;
}

/** The anchor itself, before any distance is taken. */
interface AnchorPoint {
  point: Point;
  radiusMeters: number;
  kind: AnchorInfo['kind'];
  at: Date;
  fixes?: number;
  /** The newest own fix that may count for the newest-own-fix test (newestCountedOwnFix). */
  newestOwn: NewestCountedOwnFix;
}

/** The newest own fix that is not weak trailing, and how many newer weak trailing ones were passed over. */
export interface NewestCountedOwnFix {
  fix: FixRow | null;
  /** Newer own fixes passed over because they are weak trailing. */
  passedOverWeak: number;
}

/**
 * The newest own fix that may count for the newest-own-fix test, from the
 * newest own fixes read (newest first): the newest that is not weak trailing,
 * each judged against the fixes read before it, as for the anchor. With
 * `ignoreWeakOwnFixes` off, the newest as it is. A weak trailing own fix says
 * where the owner's phone went, so unlike the anchor there is no fallback to
 * one: when every fix read is weak trailing, none counts.
 */
export function newestCountedOwnFix<T extends FixRow>(newestOwn: readonly T[], weak: WeakFixSettings): NewestCountedOwnFix {
  if (newestOwn.length === 0) return { fix: null, passedOverWeak: 0 };
  if (!weak.ignoreWeakOwnFixes) return { fix: newestOwn[0]!, passedOverWeak: 0 };
  const asOwn = newestOwn.map((f) => ({ ...f, reporter_class: 'own' as const }));
  for (let i = 0; i < newestOwn.length; i++) {
    if (!isWeakTrailingOwnFix(asOwn[i]!, asOwn.slice(i + 1), weak)) return { fix: newestOwn[i]!, passedOverWeak: i };
  }
  return { fix: null, passedOverWeak: newestOwn.length };
}

/** The outcome of the newest-own-fix test for an other fix (specs/modules/trackers.md, "The newest own fix"). */
export type NewestOwnTest =
  /** No own fix counted: none on record, every one read weak trailing, or the counted one too old. */
  | { counted: false; reason: 'none' | 'weak-trailing' | 'too-old'; fix_id?: string; age_seconds?: number; passed_over_weak: number }
  /** An own fix counted: `within` keeps the fix from opening. */
  | {
      counted: true;
      fix_id: string;
      age_seconds: number;
      distance_meters: number;
      /** The fix's bound plus the anchor's radius. */
      limit_meters: number;
      within: boolean;
      passed_over_weak: number;
    };

/**
 * Test an other fix against the tracker's newest own fix: `point` is the
 * fix's tested point (fixReach), `boundMeters` its bound, `radiusMeters` the
 * anchor's radius. The own fix counts when it is no more than
 * `newestOwnMinutes` before the fix; its accuracy is not read. Pure.
 */
export function newestOwnTest(
  fix: Pick<FixRow, 'fix_at'>,
  point: Point,
  boundMeters: number,
  radiusMeters: number,
  newest: NewestCountedOwnFix,
  newestOwnMinutes: number
): NewestOwnTest {
  const passed_over_weak = newest.passedOverWeak;
  if (!newest.fix) return { counted: false, reason: passed_over_weak > 0 ? 'weak-trailing' : 'none', passed_over_weak };
  const age_seconds = (fix.fix_at.getTime() - newest.fix.fix_at.getTime()) / 1000;
  if (age_seconds > newestOwnMinutes * 60) {
    return { counted: false, reason: 'too-old', fix_id: newest.fix.id, age_seconds, passed_over_weak };
  }
  const distance_meters = haversineMeters(point, newest.fix);
  const limit_meters = boundMeters + radiusMeters;
  return {
    counted: true,
    fix_id: newest.fix.id,
    age_seconds,
    distance_meters,
    limit_meters,
    within: distance_meters <= limit_meters,
    passed_over_weak,
  };
}

/** How asking the owner's devices went for one fix (askFirst). */
export type AskOutcome =
  /** Asking is off, the location module is absent, or the with-owner test is off. */
  | { status: 'off' }
  /** The stored positions already passed the test: no need to ask. */
  | { status: 'not-needed' }
  /** Not asked, and why. */
  | { status: 'not-asked'; reason: 'fix-too-old' | 'no-askable-device' | 'devices-fresh' | 'timeout' | 'none-sent' | 'error' }
  /** Asked: a request is still pending, one was answered, or none was answered. */
  | { status: 'pending' | 'answered' | 'no-answer'; requests: number };

/**
 * What a stranger-ping opened on, kept in the condition's `decision`: ids,
 * times and meters, never a position.
 */
export interface OpenDecision {
  [key: string]: unknown;
  fix_id: string;
  fix_at: string;
  observed_at: string;
  evaluated_at: string;
  anchor: {
    kind: AnchorInfo['kind'];
    fixes: number | null;
    at: string;
    distance_meters: number;
    bound_meters: number;
    moved_meters: number;
    radius_meters: number;
  } | null;
  newest_own: NewestOwnTest | null;
  with_owner: WithOwnerVerdict['kind'] | 'off';
  ask: AskOutcome;
}

/**
 * True when the newest polled fixes put the tracker back at its anchor: there
 * are `closeFixes` of them, the newest is an other fix, and each is an own fix
 * or an other fix whose tested point is within its own reach of the anchor
 * (`reachOf`: the point, moved for the phone's motion, and the distance it may
 * be off). A fix with no reporter breaks the run. `newestPolled` is newest
 * first and holds no history fix.
 */
export function isBackAtAnchor(
  newestPolled: readonly FixRow[],
  classOf: (fix: FixRow) => 'own' | 'other' | 'unknown',
  anchor: Point,
  reachOf: (fix: FixRow) => { point: Point; meters: number },
  closeFixes: number
): boolean {
  if (closeFixes < 1 || newestPolled.length < closeFixes) return false;
  const run = newestPolled.slice(0, closeFixes);
  if (classOf(run[0]!) !== 'other') return false;
  return run.every((fix) => {
    const cls = classOf(fix);
    if (cls === 'own') return true;
    if (cls !== 'other') return false;
    const reach = reachOf(fix);
    return haversineMeters(reach.point, anchor) <= reach.meters;
  });
}

/**
 * The component-wise median of a set of points: the median of the latitudes
 * and the median of the longitudes, each on its own. An even count takes the
 * mean of the two middle values. One point is itself. Null for none.
 */
export function componentMedian(points: readonly Point[]): Point | null {
  if (points.length === 0) return null;
  return {
    latitude: median(points.map((p) => p.latitude)),
    longitude: median(points.map((p) => p.longitude)),
  };
}

/** The most own fixes read to fill the anchor once weak trailing ones are left out. */
export const ANCHOR_FETCH_CAP = 100;

/** How many newest own fixes to read for an anchor of `anchorFixes`. */
export function anchorFetchCount(anchorFixes: number, weak: Pick<WeakFixSettings, 'ignoreWeakOwnFixes'>): number {
  if (!weak.ignoreWeakOwnFixes) return anchorFixes;
  return Math.max(anchorFixes, Math.min(anchorFixes * 3 + 3, ANCHOR_FETCH_CAP));
}

/**
 * The own fixes the anchor is the median of, newest first, from the newest own
 * fixes read (newest first). With `ignoreWeakOwnFixes`, weak trailing ones are
 * left out, each judged against the fixes read before it; when that leaves
 * none, the newest `anchorFixes` as they are.
 */
export function pickAnchorFixes<T extends FixRow>(newestOwn: readonly T[], anchorFixes: number, weak: WeakFixSettings): T[] {
  const newest = newestOwn.slice(0, anchorFixes);
  if (!weak.ignoreWeakOwnFixes) return newest;
  const asOwn = newestOwn.map((f) => ({ ...f, reporter_class: 'own' as const }));
  const kept = newestOwn.filter((_, i) => !isWeakTrailingOwnFix(asOwn[i]!, asOwn.slice(i + 1), weak));
  return kept.length > 0 ? kept.slice(0, anchorFixes) : newest;
}

function anchorInfo(anchor: AnchorPoint, from: Point, boundMeters?: number, movedMeters?: number): AnchorInfo {
  return {
    distanceMeters: haversineMeters(from, anchor.point),
    radiusMeters: anchor.radiusMeters,
    ...(boundMeters !== undefined ? { boundMeters } : {}),
    ...(movedMeters ? { movedMeters } : {}),
    kind: anchor.kind,
    at: anchor.at,
    ...(anchor.fixes !== undefined ? { fixes: anchor.fixes } : {}),
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Context {
  now: Date;
  rules: Rules;
  zoneName: string | null;
  anchor?: AnchorInfo | null;
  back?: BackAtAnchor;
  withOwner?: WithOwnerClose;
  /** The evaluation's gathered pushes (One push per event); absent sends at once. */
  batch?: PendingPush[];
  /** The fix a stranger-ping push is about, so it can be grouped with others. */
  pushFix?: EventFix;
  /** That tracker's `withOwnerMeters`: how near two fixes must be to be one event. */
  eventMeters?: number;
  /** The inputs a stranger-ping opens on, kept with the condition. */
  decision?: OpenDecision;
}

/** What a fix needs to be compared with another for One push per event. */
export type EventFix = Pick<FixRow, 'fix_at' | 'latitude' | 'longitude' | 'reported_by'>;

/** A stranger-ping push held until the end of the evaluation. */
interface PendingPush {
  tracker: TrackerRow;
  transition: 'open' | 'move';
  input: NotifyInput;
  fix: EventFix;
  meters: number;
  /** Mark the condition announced once the push went out. */
  onSent: () => Promise<void>;
}

/** Two fixes this close in time (and in place) are one event. */
export const EVENT_SECONDS = 60;

/**
 * Group fixes that are one event: the same reporter at the same fix time, or
 * fix times within 60 seconds and positions within the smaller of the two
 * `meters`. Transitive. Returns groups of indexes into `items`, each in the
 * order given, the groups ordered by their first member.
 */
export function groupPushEvents(items: readonly { fix: EventFix; meters: number }[]): number[][] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!;
      const b = items[j]!;
      const dtMs = Math.abs(a.fix.fix_at.getTime() - b.fix.fix_at.getTime());
      const sameReport = a.fix.reported_by !== null && a.fix.reported_by === b.fix.reported_by && dtMs === 0;
      const together = dtMs <= EVENT_SECONDS * 1000 && haversineMeters(a.fix, b.fix) <= Math.min(a.meters, b.meters);
      if (sameReport || together) {
        const ri = find(i);
        const rj = find(j);
        if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
      }
    }
  }
  const groups = new Map<number, number[]>();
  items.forEach((_, i) => {
    const root = find(i);
    const g = groups.get(root);
    if (g) g.push(i);
    else groups.set(root, [i]);
  });
  return [...groups.values()];
}

/** "A", "A and B", "A, B and C". */
function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * One push for a group of stranger-ping pushes off one event. A group of one
 * is its own push. A larger group names every tracker, goes at the highest
 * priority among them, carries one paragraph per tracker (what its own push
 * would have said) and the map link of the first tracker at that priority.
 * Exported for tests.
 */
export function groupMessage(
  members: readonly { tracker: Pick<TrackerRow, 'name'>; transition: 'open' | 'move'; input: NotifyInput }[]
): NotifyInput {
  if (members.length === 1) return members[0]!.input;
  const priority: AlertPriority = members.some((m) => m.input.priority === 'interrupt') ? 'interrupt' : 'notice';
  const lead = members.find((m) => m.input.priority === priority) ?? members[0]!;
  const names = nameList(members.map((m) => m.tracker.name));
  const title = members.every((m) => m.transition === 'move')
    ? `${names}: reported again, moved, away from their anchors`
    : `${names}: another phone reported them away from their anchors`;
  const body = members.map((m) => `${m.input.title}. ${m.input.body}`).join('\n\n');
  return {
    priority,
    title,
    body,
    ...(lead.input.url ? { url: lead.input.url, urlTitle: lead.input.urlTitle ?? 'Map of last fix' } : {}),
  };
}

/** The reason the module gives the location module when it asks. */
export const LOCATION_ASK_REASON = 'trackers:stranger-ping';

/** The id a location device goes by among the owner's phones. */
export const locationPhoneId = (deviceId: string) => `location:${deviceId}`;

export interface ConditionEngineOptions {
  /** The location module, when present: its devices are owner phones, and can be asked. */
  location?: LocationService | null;
  /** Told when requests were made for a fix of `trackerId`, so the caller can evaluate again when they end. */
  onAsked?: (trackerId: string, requests: LocationRequest[]) => void;
  /** The longest an evaluation waits for the location module to send a request (default 15 s). */
  askTimeoutMs?: number;
}

/** The longest an evaluation waits on `location.request()`. */
export const ASK_TIMEOUT_MS = 15_000;

/** The owner's phones and their positions around one fix, split by where they come from. */
interface OwnerEvidence {
  vendorPhones: OwnerPhone[];
  vendorFixes: PhonePosition[];
  devices: LocationDevice[];
  devicePhones: OwnerPhone[];
  deviceFixes: PhonePosition[];
}

export class ConditionEngine {
  private readonly location: LocationService | null;
  private readonly onAsked: ConditionEngineOptions['onAsked'];
  private readonly askTimeoutMs: number;
  /** Evaluations run one at a time: a poll and an answering position never interleave. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: TrackerStore,
    private readonly sink: AlertSink | null,
    private readonly log: FastifyBaseLogger,
    options: ConditionEngineOptions = {}
  ) {
    this.location = options.location ?? null;
    this.onAsked = options.onAsked;
    this.askTimeoutMs = options.askTimeoutMs ?? ASK_TIMEOUT_MS;
  }

  /**
   * Evaluate the rules for `trackers` (every one, or only those in `only`).
   * The whole list is still read for the owner's phones.
   */
  evaluate(
    trackers: TrackerRow[],
    rules: Rules,
    now: Date,
    only?: ReadonlySet<string>
  ): Promise<EvaluationSummary> {
    const run = this.chain.then(() => this.evaluateNow(trackers, rules, now, only));
    this.chain = run.catch(() => {});
    return run;
  }

  private async evaluateNow(
    trackers: TrackerRow[],
    rules: Rules,
    now: Date,
    only?: ReadonlySet<string>
  ): Promise<EvaluationSummary> {
    const summary: EvaluationSummary = { opened: 0, closed: 0, reminded: 0, notified: 0 };
    const own = ownReporterIndex(await this.store.listOwnReporters());
    const batch: PendingPush[] = [];

    for (const tracker of trackers) {
      if (only && !only.has(tracker.id)) continue;
      const entry = matchRule(tracker, rules);
      const missing = entry?.missing === true;
      const base = { now, rules, zoneName: null };
      const pingBase: Context = { ...base, batch };

      // stale
      let stale: Desired = 'off';
      if (entry && !missing) {
        const hours = entry.staleHours ?? rules.defaults.staleHours;
        stale = isStale(tracker, hours, now) ? 'open' : 'closed';
      }
      await this.apply(tracker, 'stale', stale, base, summary);

      // left-zone
      let left: Desired = 'off';
      const zoneName = missing ? null : (entry?.zone ?? null);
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

      // stranger-ping
      const pingOn = entry !== null && !missing && entry.strangerPing !== false;
      await this.strangerPing(
        tracker,
        pingOn,
        ceilingFor(entry, rules.defaults),
        entry?.anchorFixes ?? rules.defaults.anchorFixes,
        entry?.closeFixes ?? rules.defaults.closeFixes,
        weakFixSettings(entry, rules.defaults),
        withOwnerSettings(entry, rules.defaults),
        entry?.newestOwnMinutes ?? rules.defaults.newestOwnMinutes,
        ownerPhones(tracker, trackers),
        own,
        pingBase,
        summary
      );

      // missing
      await this.missing(tracker, missing, base, summary);
    }
    await this.flush(batch, summary);
    return summary;
  }

  /** Send the evaluation's gathered stranger-ping pushes, one per event. */
  private async flush(batch: PendingPush[], summary: EvaluationSummary): Promise<void> {
    for (const indexes of groupPushEvents(batch)) {
      const members = indexes.map((i) => batch[i]!);
      const input = groupMessage(members);
      if (members.length > 1) {
        this.log.info(
          { trackers: members.map((m) => m.tracker.id), priority: input.priority },
          'Trackers: one push for several trackers off one event'
        );
      }
      if (await this.deliver(input, members[0]!.tracker, 'stranger-ping')) {
        for (const m of members) await m.onSent();
        summary.notified++;
      }
    }
  }

  /**
   * Send a push now, or, for a stranger-ping push in an evaluation that
   * gathers them, hold it for the end of the evaluation (flush).
   */
  private async send(
    tracker: TrackerRow,
    rule: RuleName,
    transition: 'open' | 'move',
    input: NotifyInput,
    ctx: Context,
    summary: EvaluationSummary,
    onSent: () => Promise<void>
  ): Promise<void> {
    if (rule === 'stranger-ping' && ctx.batch && ctx.pushFix) {
      ctx.batch.push({ tracker, transition, input, fix: ctx.pushFix, meters: ctx.eventMeters ?? 0, onSent });
      return;
    }
    if (await this.deliver(input, tracker, rule)) {
      await onSent();
      summary.notified++;
    }
  }

  /**
   * stranger-ping: distance from the anchor against the newest fix's bound
   * (bound.ts), which allows for its signal strength and accuracy and is at
   * most `ceilingMeters`. The anchor is the component-wise median of the newest `anchorFixes` own
   * fixes, so one stray own fix does not move it; or the oldest fix the poll
   * stored when the tracker has no own fix (a history fix is never an anchor).
   * Weak trailing own fixes are left out of the median (see weak-fix.ts).
   * An open one closes on an own fix, or when the newest `closeFixes` polled
   * fixes are back within their bounds of the anchor (isBackAtAnchor), or
   * when the newest fix is an other fix with the owner (withOwnerVerdict).
   * With the owner, or held for a fresher phone position, it neither opens nor
   * re-announces.
   */
  private async strangerPing(
    tracker: TrackerRow,
    on: boolean,
    ceilingMeters: number,
    anchorFixes: number,
    closeFixes: number,
    weak: WeakFixSettings,
    withOwner: WithOwnerSettings,
    newestOwnMinutes: number,
    phones: TrackerRow[],
    own: OwnReporters,
    ctx: Context,
    summary: EvaluationSummary
  ): Promise<void> {
    if (!on) return this.apply(tracker, 'stranger-ping', 'off', ctx, summary);
    const newest = tracker.last_fix_id ? await this.store.getFix(tracker.last_fix_id) : null;
    if (!newest) return this.apply(tracker, 'stranger-ping', 'keep', ctx, summary);

    const ownIds = own.get(tracker.provider);
    const cls = classifyReporter(newest.reported_by, ownIds);
    if (cls === 'own') return this.apply(tracker, 'stranger-ping', 'closed', ctx, summary);

    const open = await this.store.getOpenCondition(tracker.id, 'stranger-ping');
    if (cls === 'unknown' && !open) return this.apply(tracker, 'stranger-ping', 'keep', ctx, summary);

    const anchorPoint = await this.anchorPoint(tracker, anchorFixes, weak, own, ceilingMeters);

    // Open, and the newest polled fixes are back at the anchor: close. Checked
    // on every evaluation, whatever the newest fix is, so a condition opened
    // before this rule existed closes on the next poll.
    if (open && anchorPoint) {
      const run = await this.store.newestPolledFixes(tracker.id, closeFixes);
      const classOf = (fix: FixRow) => classifyReporter(fix.reported_by, ownIds);
      // Circle against circle: the fix's bound plus the anchor's radius, from
      // the fix's tested point.
      const reachOf = (fix: FixRow) => {
        const r = fixReach(fix, ceilingMeters);
        return { point: r.point, meters: r.boundMeters + anchorPoint.radiusMeters };
      };
      if (isBackAtAnchor(run, classOf, anchorPoint.point, reachOf, closeFixes)) {
        const anchor = anchorInfo(anchorPoint, run[0]!);
        const others = run.slice(0, closeFixes).filter((f) => classOf(f) === 'other');
        const boundMeters = Math.max(...others.map((f) => reachOf(f).meters));
        return this.apply(
          tracker,
          'stranger-ping',
          'closed',
          { ...ctx, anchor, back: { fixes: closeFixes, boundMeters } },
          summary
        );
      }
    }
    if (cls === 'unknown') return this.apply(tracker, 'stranger-ping', 'keep', ctx, summary);

    const reach = fixReach(newest, ceilingMeters);
    const bound = reach.boundMeters;
    const anchor = anchorPoint ? anchorInfo(anchorPoint, reach.point, bound, reach.movedMeters) : null;
    const pingCtx: Context = { ...ctx, anchor, pushFix: newest, eventMeters: withOwner.withOwnerMeters };
    const withOwnerClose = (v: Extract<WithOwnerVerdict, { kind: 'with' }>): Context => ({
      ...ctx,
      withOwner: {
        distanceMeters: v.distanceMeters,
        dtSeconds: v.dtSeconds,
        phoneAfter: v.phoneAt.getTime() > newest.fix_at.getTime(),
      },
    });

    if (!open) {
      const beyond = anchor !== null && anchor.distanceMeters > bound + anchor.radiusMeters;
      if (!beyond || !anchorPoint) return this.apply(tracker, 'stranger-ping', 'keep', pingCtx, summary);
      const decision: OpenDecision = {
        fix_id: newest.id,
        fix_at: newest.fix_at.toISOString(),
        observed_at: newest.observed_at.toISOString(),
        evaluated_at: ctx.now.toISOString(),
        anchor: {
          kind: anchor.kind,
          fixes: anchor.fixes ?? null,
          at: anchor.at.toISOString(),
          distance_meters: round1(anchor.distanceMeters),
          bound_meters: round1(bound),
          moved_meters: round1(reach.movedMeters),
          radius_meters: round1(anchor.radiusMeters),
        },
        newest_own: null,
        with_owner: withOwner.withOwner ? 'no' : 'off',
        ask: { status: 'off' },
      };
      // Next to the newest own fix: the median lags a tracker that just moved with its owner.
      const nt = newestOwnTest(newest, reach.point, bound, anchorPoint.radiusMeters, anchorPoint.newestOwn, newestOwnMinutes);
      decision.newest_own = roundTest(nt);
      if (nt.counted && nt.within) {
        this.log.info({ tracker: tracker.id, reason: 'newest-own-fix', decision }, 'Trackers: stranger-ping not opened');
        return this.apply(tracker, 'stranger-ping', 'keep', pingCtx, summary);
      }
      // With the owner, or waiting for a fresher phone position or an answer: not yet.
      const { verdict: v, ask } = await this.askFirst(tracker, newest, phones, withOwner, ctx.now);
      decision.ask = ask;
      if (withOwner.withOwner) decision.with_owner = v.kind;
      if (v.kind !== 'no') {
        this.log.info(
          { tracker: tracker.id, reason: v.kind === 'with' ? 'with-owner' : 'held', decision },
          'Trackers: stranger-ping not opened'
        );
        return this.apply(tracker, 'stranger-ping', 'keep', pingCtx, summary);
      }
      return this.apply(tracker, 'stranger-ping', 'open', { ...pingCtx, decision }, summary);
    }

    // Open, and the newest (other) fix is next to one of the owner's phones:
    // close. Checked on every evaluation, so one opened before this test
    // existed closes on the next poll.
    const v0 = withOwner.withOwner
      ? this.plainVerdict(newest, await this.ownerEvidence(newest, phones, withOwner), withOwner, ctx.now)
      : ({ kind: 'no' } as const);
    if (v0.kind === 'with') return this.apply(tracker, 'stranger-ping', 'closed', withOwnerClose(v0), summary);

    // Open and announced: a later other fix beyond `ceilingMeters` from the fix
    // last announced is announced again at interrupt, because the thing is
    // moving. Two scattered fixes are compared here, so the flat ceiling, not
    // one fix's bound.
    if (open.announced_at && newest.id !== open.announced_fix_id) {
      const lastId = open.announced_fix_id ?? open.opened_fix_id;
      const last: FixRow | null = lastId ? await this.store.getFix(lastId) : null;
      if (last && haversineMeters(newest, last) > ceilingMeters) {
        const { verdict: v } = await this.askFirst(tracker, newest, phones, withOwner, ctx.now);
        // An answer put it next to the owner: close, as any with-owner fix does.
        if (v.kind === 'with') return this.apply(tracker, 'stranger-ping', 'closed', withOwnerClose(v), summary);
        // Held for a fresher phone position, or for an answer: not yet.
        if (v.kind === 'hold') return this.apply(tracker, 'stranger-ping', 'keep', pingCtx, summary);
        // A move is a notice (message()); the open already earned the interrupt.
        return this.send(
          tracker,
          'stranger-ping',
          'move',
          message('move', 'stranger-ping', tracker, open, pingCtx),
          pingCtx,
          summary,
          () => this.store.markAnnounced(open.id, ctx.now, newest.id)
        );
      }
    }
    return this.apply(tracker, 'stranger-ping', 'keep', pingCtx, summary);
  }

  /** The with-owner verdict from what is stored: every phone, vendor and location, in the test and the hold. */
  private plainVerdict(fix: FixRow, evidence: OwnerEvidence, settings: WithOwnerSettings, now: Date): WithOwnerVerdict {
    return withOwnerVerdict(
      fix,
      [...evidence.vendorPhones, ...evidence.devicePhones],
      [...evidence.vendorFixes, ...evidence.deviceFixes],
      settings,
      now
    );
  }

  /**
   * The owner's phones around an other fix: the provider's reporting devices
   * with their stored fixes within `withOwnerMinutes`, and the location
   * module's registered devices with each one's position nearest in time to
   * the fix within that window. A location position's time is its `at`.
   */
  private async ownerEvidence(fix: FixRow, phones: TrackerRow[], settings: WithOwnerSettings): Promise<OwnerEvidence> {
    const windowMs = settings.withOwnerMinutes * 60_000;
    const t = fix.fix_at.getTime();
    // Read past the window by the neighbor limit, so a position near its edge
    // still has a neighbor for the phone's speed (withOwnerVerdict keeps the
    // test itself to the window).
    const reachMs = windowMs + PHONE_SPEED_NEIGHBOR_MS;
    const vendorFixes: PhonePosition[] =
      phones.length === 0
        ? []
        : (
            await this.store.fixesOfTrackersBetween(
              phones.map((p) => p.id),
              new Date(t - reachMs),
              new Date(t + reachMs)
            )
          ).map((f) => ({
            tracker_id: f.tracker_id,
            fix_at: f.fix_at,
            latitude: f.latitude,
            longitude: f.longitude,
            speed: reportedSpeed(f.details),
          }));
    const evidence: OwnerEvidence = { vendorPhones: phones, vendorFixes, devices: [], devicePhones: [], deviceFixes: [] };
    if (!this.location) return evidence;
    try {
      evidence.devices = await this.location.devices();
      for (const d of evidence.devices) {
        const id = locationPhoneId(d.device_id);
        evidence.devicePhones.push({ id, last_fix_at: d.latest?.at ?? null });
        const p = await this.location.nearest(d.device_id, fix.fix_at, settings.withOwnerMinutes * 60);
        if (p) {
          evidence.deviceFixes.push({
            tracker_id: id,
            fix_at: p.at,
            latitude: p.latitude,
            longitude: p.longitude,
            speed: p.speed_mps,
          });
        }
      }
    } catch (err) {
      this.log.warn({ err }, 'Trackers: could not read the location module; its devices are left out of this test');
      return { ...evidence, devices: [], devicePhones: [], deviceFixes: [] };
    }
    return evidence;
  }

  /**
   * The with-owner verdict for an other fix F that would open or re-announce,
   * asking first (specs/modules/trackers.md, "Asking first").
   *
   * The asks already made for F, and how each stands, are read BEFORE the
   * phones' positions, so an answer stored in between is seen as a position
   * (or leaves its request pending), never as "answered, and nothing passes".
   *
   * - The plain test over every stored phone position passes: with the owner.
   * - F was asked about: an answering position is also tested on its own,
   *   with the usual formula, so a nearer-in-time position cannot hide it.
   *   Then: a request still pending holds; an answered one (none passing)
   *   opens now, with no vendor hold; none answered leaves the hold on the
   *   vendor's reporting devices.
   * - F was not asked about: ask, unless asking is off, the location module
   *   is absent, F's fix time is more than `withOwnerMinutes` before now (no
   *   answer could fall inside the test's window), no device can be asked, or
   *   every device that can be asked already has a position at or after F.
   *   A request that does not come back from the location module within
   *   `askTimeoutMs` counts as nothing asked.
   */
  private async askFirst(
    tracker: TrackerRow,
    fix: FixRow,
    phones: TrackerRow[],
    settings: WithOwnerSettings,
    now: Date
  ): Promise<{ verdict: WithOwnerVerdict; ask: AskOutcome }> {
    if (!settings.withOwner) return { verdict: { kind: 'no' }, ask: { status: 'off' } };
    const asking = settings.withOwnerAsk && this.location !== null;

    // 1. The asks for F and their states, first.
    let states: LocationRequest[] | null = null;
    if (asking) {
      try {
        const asks = await this.store.locationAsks(fix.id);
        if (asks.length > 0) states = await this.location!.requests(asks.map((a) => a.request_id));
      } catch (err) {
        this.log.warn({ err, tracker: tracker.id }, 'Trackers: could not read the location asks; deciding without them');
        const verdict = this.plainVerdict(fix, await this.ownerEvidence(fix, phones, settings), settings, now);
        return { verdict, ask: { status: 'not-asked', reason: 'error' } };
      }
    }

    // 2. Then the phones' positions.
    const evidence = await this.ownerEvidence(fix, phones, settings);
    const plain = this.plainVerdict(fix, evidence, settings, now);
    if (!asking) return { verdict: plain, ask: { status: 'off' } };
    if (plain.kind === 'with') return { verdict: plain, ask: { status: 'not-needed' } };
    const notAsked = (reason: Extract<AskOutcome, { status: 'not-asked' }>['reason']) => ({
      verdict: plain,
      ask: { status: 'not-asked', reason } as AskOutcome,
    });

    if (states === null) {
      // 3. Not asked yet: ask, when an answer could still count.
      const windowMs = settings.withOwnerMinutes * 60_000;
      if (now.getTime() - fix.fix_at.getTime() > windowMs) return notAsked('fix-too-old');
      const askable = evidence.devices.filter((d) => d.can_ask);
      if (askable.length === 0) return notAsked('no-askable-device');
      if (askable.every((d) => d.latest !== null && d.latest.at.getTime() >= fix.fix_at.getTime())) {
        return notAsked('devices-fresh');
      }
      try {
        const asked = await this.requestWithin(this.askTimeoutMs);
        if (asked === 'timeout') {
          this.log.warn(
            { tracker: tracker.id, fix: fix.id, timeoutMs: this.askTimeoutMs },
            'Trackers: the location module did not send the request in time; deciding without asking'
          );
          return notAsked('timeout');
        }
        if (asked.length === 0) return notAsked('none-sent');
        await this.store.recordLocationAsks(
          fix.id,
          asked.map((r) => r.id),
          now
        );
        this.log.info({ tracker: tracker.id, fix: fix.id, requests: asked.length }, 'Trackers: asked the owner’s devices before alarming');
        this.onAsked?.(tracker.id, asked);
        states = asked;
      } catch (err) {
        this.log.warn({ err, tracker: tracker.id }, 'Trackers: could not ask the location module; deciding without it');
        return notAsked('error');
      }
    }

    // 4. Each answering position, tested on its own.
    const requests = states.length;
    const answered = states.some((r) => r.status === 'answered');
    for (const r of states) {
      if (r.status !== 'answered' || !r.position_id) continue;
      const p = await this.location!.position(r.position_id).catch(() => null);
      if (!p) continue;
      const dtSeconds = Math.abs(p.at.getTime() - fix.fix_at.getTime()) / 1000;
      const distanceMeters = haversineMeters(p, fix);
      // The same allowance as the plain test; an answering position has no
      // neighbor at hand, so only its own reported speed scales it.
      const allowance = withOwnerAllowance(settings, dtSeconds, p.speed_mps ?? 0);
      if (dtSeconds <= settings.withOwnerMinutes * 60 && distanceMeters <= allowance.meters) {
        return {
          verdict: { kind: 'with', distanceMeters, dtSeconds, phoneAt: p.at, rateMetersPerSecond: allowance.rateMetersPerSecond },
          ask: { status: 'answered', requests },
        };
      }
    }

    if (states.some((r) => r.status === 'pending')) return { verdict: { kind: 'hold' }, ask: { status: 'pending', requests } };
    if (answered) return { verdict: { kind: 'no' }, ask: { status: 'answered', requests } };
    // No answer: the hold as it was without asking, on the vendor's reporting devices.
    return {
      verdict: withOwnerVerdict(fix, evidence.vendorPhones, evidence.vendorFixes, settings, now),
      ask: { status: 'no-answer', requests },
    };
  }

  /** `location.request()`, or `timeout` when it has not come back within `ms`. */
  private async requestWithin(ms: number): Promise<LocationRequest[] | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms);
    });
    try {
      return await Promise.race([this.location!.request(LOCATION_ASK_REASON), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The stranger-ping anchor: the median of the newest own fixes, else the
   * oldest polled fix; with its radius (bound.ts): from the own fixes, or the
   * oldest fix's bound.
   */
  private async anchorPoint(
    tracker: TrackerRow,
    anchorFixes: number,
    weak: WeakFixSettings,
    own: OwnReporters,
    ceilingMeters: number
  ): Promise<AnchorPoint | null> {
    const newestOwn = await this.store.newestFixesFrom(
      tracker.id,
      ownIdsFor(own, tracker.provider),
      anchorFetchCount(anchorFixes, weak)
    );
    const ownFixes = pickAnchorFixes(newestOwn, anchorFixes, weak);
    const ownPoint = componentMedian(ownFixes);
    if (ownPoint) {
      return {
        point: ownPoint,
        radiusMeters: anchorRadiusMeters(ownPoint, ownFixes, haversineMeters),
        kind: 'own',
        at: ownFixes[0]!.fix_at,
        fixes: ownFixes.length,
        newestOwn: newestCountedOwnFix(newestOwn, weak),
      };
    }
    const oldest = await this.store.oldestPolledFix(tracker.id);
    return oldest
      ? {
          point: oldest,
          radiusMeters: fixBoundMeters(oldest, ceilingMeters),
          kind: 'oldest',
          at: oldest.fix_at,
          newestOwn: { fix: null, passedOverWeak: 0 },
        }
      : null;
  }

  /**
   * missing: one interrupt per new fix, whoever reported it and wherever it
   * is. When the flag is first seen the newest fix is the baseline, announced
   * by nobody; only fixes after it are news. Never reminds; closes silently.
   */
  private async missing(tracker: TrackerRow, flagged: boolean, ctx: Context, summary: EvaluationSummary): Promise<void> {
    const open = await this.store.getOpenCondition(tracker.id, 'missing');
    if (!flagged) {
      if (open) {
        await this.store.closeCondition(open.id, ctx.now);
        summary.closed++;
        this.log.info({ tracker: tracker.id, rule: 'missing', silent: true }, 'Trackers: condition closed');
      }
      return;
    }
    if (!open) {
      const condition = await this.store.openCondition({
        trackerId: tracker.id,
        rule: 'missing',
        priority: RULE_PRIORITY.missing,
        openedAt: ctx.now,
        openedFixId: tracker.last_fix_id,
      });
      await this.store.markFixAnnounced(condition.id, tracker.last_fix_id);
      summary.opened++;
      this.log.info({ tracker: tracker.id, rule: 'missing' }, 'Trackers: condition opened, baseline set');
      return;
    }
    if (!tracker.last_fix_id || tracker.last_fix_id === open.announced_fix_id) return;
    if (await this.deliver(message('fix', 'missing', tracker, open, ctx), tracker, 'missing')) {
      await this.store.markAnnounced(open.id, ctx.now, tracker.last_fix_id);
      summary.notified++;
    }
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
        ...(ctx.decision ? { decision: ctx.decision } : {}),
      });
      summary.opened++;
      this.log.info(
        { tracker: tracker.id, rule, ...(ctx.decision ? { decision: ctx.decision } : {}) },
        'Trackers: condition opened'
      );
      const fixId = tracker.last_fix_id;
      return this.send(tracker, rule, 'open', message('open', rule, tracker, condition, ctx), ctx, summary, () =>
        this.store.markAnnounced(condition.id, ctx.now, fixId)
      );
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
      const fixId = tracker.last_fix_id;
      return this.send(tracker, rule, 'open', message('open', rule, tracker, open, ctx), ctx, summary, () =>
        this.store.markAnnounced(open.id, ctx.now, fixId)
      );
    }

    const remindHours = ctx.rules.defaults.remindHours;
    if (remindHours <= 0) return;
    // A stranger-ping movement announcement moves announced_at, which restarts
    // the reminder clock: the later of the two is the last word sent.
    const last = Math.max(open.announced_at.getTime(), open.last_reminded_at?.getTime() ?? 0);
    if (ctx.now.getTime() - last < remindHours * HOUR_MS) return;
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

/** A vendor phone fix's reported speed in m/s: `speed` in `details` when 0 or more, else null. */
function reportedSpeed(details: Record<string, unknown>): number | null {
  const v = details.speed;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

// ── messages ──────────────────────────────────────────────────────────────

type Transition = 'open' | 'remind' | 'close' | 'move' | 'fix';

const RULE_LINE: Record<RuleName, (zone: string) => string> = {
  stale: () => 'Rule: stale.',
  'left-zone': (zone) => `Rule: left-zone (${zone}).`,
  'stranger-ping': () => 'Rule: stranger-ping.',
  missing: () => 'Rule: missing.',
};

/** Build the notification for a transition. Exported for tests. */
export function message(
  transition: Transition,
  rule: RuleName,
  tracker: TrackerRow,
  condition: Pick<ConditionRow, 'opened_fix_id' | 'priority'> & Partial<Pick<ConditionRow, 'decision'>>,
  ctx: {
    now: Date;
    zoneName: string | null;
    anchor?: AnchorInfo | null;
    back?: BackAtAnchor;
    withOwner?: WithOwnerClose;
  }
): NotifyInput {
  // Opening and a missing tracker's new fix keep the rule's priority;
  // a stranger-ping move, reminders and closes are notices.
  const priority: AlertPriority = transition === 'open' || transition === 'fix' ? condition.priority : 'notice';
  const age = formatAge(fixAgeMs(tracker, ctx.now));
  const zone = ctx.zoneName ?? 'its zone';
  const name = tracker.name;
  const away = ctx.anchor ? `${Math.round(ctx.anchor.distanceMeters)} m from its anchor` : 'away from its anchor';

  let title: string;
  if (rule === 'stale') {
    if (transition === 'open') title = `${name}: no new fix in ${age}`;
    else if (transition === 'remind') title = `${name}: still no new fix (${age})`;
    else
      title =
        tracker.last_fix_id !== condition.opened_fix_id
          ? `${name}: new fix`
          : `${name}: no longer past the stale threshold`;
  } else if (rule === 'left-zone') {
    if (transition === 'open') title = `${name}: last fix outside ${zone}`;
    else if (transition === 'remind') title = `${name}: last fix still outside ${zone}`;
    else title = `${name}: fix back inside ${zone}`;
  } else if (rule === 'stranger-ping') {
    if (transition === 'open') title = `${name}: another phone reported it ${away}`;
    else if (transition === 'move') title = `${name}: reported again, moved, ${away}`;
    else if (transition === 'remind') title = `${name}: last fix still from another phone, ${away}`;
    else if (ctx.withOwner) title = `${name}: reported next to one of your own phones`;
    else if (ctx.back)
      title = `${name}: reported back within ${Math.round(ctx.back.boundMeters)} m of its anchor by another phone`;
    else title = `${name}: your own phone reported it`;
  } else {
    title = `${name}: new fix (marked missing)`;
  }

  let body: string;
  let url: string | undefined;
  if (tracker.last_fix_at && tracker.last_latitude !== null && tracker.last_longitude !== null) {
    const accuracy =
      tracker.last_accuracy_meters === null ? 'unknown' : `±${Math.round(tracker.last_accuracy_meters)} m`;
    body = `${RULE_LINE[rule](zone)} Last fix ${formatUtc(tracker.last_fix_at)}, ${age} ago, accuracy ${accuracy}.`;
    url = mapUrl({ latitude: tracker.last_latitude, longitude: tracker.last_longitude });
  } else {
    body = `${RULE_LINE[rule](zone)} No fix since first seen ${formatUtc(tracker.first_seen_at)}, ${age} ago.`;
  }
  if (rule === 'stranger-ping' && ctx.anchor && (transition !== 'close' || ctx.back)) {
    const anchorAge = formatAge(Math.max(0, ctx.now.getTime() - ctx.anchor.at.getTime()));
    const what =
      ctx.anchor.kind === 'oldest'
        ? 'the oldest stored fix (no own fix on record)'
        : (ctx.anchor.fixes ?? 1) > 1
          ? `the median of the last ${ctx.anchor.fixes} own fixes`
          : 'the last own fix';
    if (transition === 'close' && ctx.back) {
      const within = `within ${Math.round(ctx.back.boundMeters)} m of its anchor`;
      const run = ctx.back.fixes > 1 ? `The last ${ctx.back.fixes} polled fixes are ${within}` : `The last polled fix is ${within}`;
      body += ` ${run}, ${what}, ${anchorAge} old.`;
    } else {
      body += ` ${Math.round(ctx.anchor.distanceMeters)} m from its anchor, ${what}, ${anchorAge} old.`;
      if (ctx.anchor.boundMeters !== undefined) {
        if (ctx.anchor.movedMeters) {
          body += ` The fix was moved ${Math.round(ctx.anchor.movedMeters)} m along the reporting phone's course, to where it was when it heard the tracker.`;
        }
        body += ` The bound for this fix, from its signal, accuracy and the phone's motion, is ${Math.round(ctx.anchor.boundMeters)} m; anchor ±${Math.round(ctx.anchor.radiusMeters)} m.`;
      }
    }
  }

  if (rule === 'stranger-ping' && transition === 'open' && askWentUnanswered(condition.decision)) {
    body += ' Your phone was asked for its position before this alert and did not answer.';
  }

  if (rule === 'stranger-ping' && transition === 'close' && ctx.withOwner) {
    const w = ctx.withOwner;
    const gap = w.dtSeconds < 60 ? `${Math.round(w.dtSeconds)}s` : formatAge(w.dtSeconds * 1000);
    body += ` One of your own phones was ${Math.round(w.distanceMeters)} m from this fix, at a position ${gap} ${w.phoneAfter ? 'after' : 'before'} it.`;
  }

  return { priority, title, body, ...(url ? { url, urlTitle: 'Map of last fix' } : {}) };
}

/** True when a stranger-ping's decision says its owner's devices were asked and none answered. */
function askWentUnanswered(decision: Record<string, unknown> | null | undefined): boolean {
  const ask = decision?.ask;
  return typeof ask === 'object' && ask !== null && (ask as { status?: unknown }).status === 'no-answer';
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** The newest-own-fix test with its meters and seconds rounded for the record. */
function roundTest(t: NewestOwnTest): NewestOwnTest {
  if (!t.counted) return t.age_seconds === undefined ? t : { ...t, age_seconds: round1(t.age_seconds) };
  return {
    ...t,
    age_seconds: round1(t.age_seconds),
    distance_meters: round1(t.distance_meters),
    limit_meters: round1(t.limit_meters),
  };
}
