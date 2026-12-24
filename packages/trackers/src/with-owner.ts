/**
 * With the owner (specs/modules/trackers.md, "Rules and alerts", "With the
 * owner").
 *
 * When the owner carries a tracker somewhere new, a stranger's phone can report
 * it there, beside the owner, before the owner's own phone does. The owner's
 * phones are trackers too (reporting devices), and the poll stores their own
 * positions like any fix. So an other fix is "with the owner" when one of those
 * phones has a stored position plausibly next to it: close in time, and close
 * in space once travel between the two times is allowed for, because a phone's
 * position lags the phone. Pure: no I/O, no clock.
 */

import { haversineMeters } from './rules.js';
import type { FixRow, RulesDefaults, TrackerRow, TrackerRuleEntry } from './types.js';

export interface WithOwnerSettings {
  /** false turns the test and the hold off. */
  withOwner: boolean;
  /** Base distance in meters, before any travel allowance. */
  withOwnerMeters: number;
  /** A phone position counts only this many minutes either side of the fix. */
  withOwnerMinutes: number;
  /** Travel allowance: meters per second between the two times, at the least. */
  withOwnerSpeed: number;
  /** The phone's own speed times this is the travel rate when that is more; 0 turns it off. */
  withOwnerSpeedFactor: number;
  /** The phone's speed counts up to this many meters per second. */
  withOwnerSpeedCap: number;
  /** The scaled rate covers this many seconds of the gap; beyond it, `withOwnerSpeed`. 0 turns it off. */
  withOwnerSpeedSeconds: number;
  /** How long an open waits for a fresher phone position; 0 turns the hold off. */
  withOwnerHoldMinutes: number;
  /** Ask the location module's devices for a fresh position before alarming. */
  withOwnerAsk: boolean;
}

/** The with-owner settings for a tracker: its entry's values, else the defaults. */
export function withOwnerSettings(entry: TrackerRuleEntry | null, defaults: RulesDefaults): WithOwnerSettings {
  return {
    withOwner: entry?.withOwner ?? defaults.withOwner,
    withOwnerMeters: entry?.withOwnerMeters ?? defaults.withOwnerMeters,
    withOwnerMinutes: entry?.withOwnerMinutes ?? defaults.withOwnerMinutes,
    withOwnerSpeed: entry?.withOwnerSpeed ?? defaults.withOwnerSpeed,
    withOwnerSpeedFactor: entry?.withOwnerSpeedFactor ?? defaults.withOwnerSpeedFactor,
    withOwnerSpeedCap: entry?.withOwnerSpeedCap ?? defaults.withOwnerSpeedCap,
    withOwnerSpeedSeconds: entry?.withOwnerSpeedSeconds ?? defaults.withOwnerSpeedSeconds,
    withOwnerHoldMinutes: entry?.withOwnerHoldMinutes ?? defaults.withOwnerHoldMinutes,
    withOwnerAsk: entry?.withOwnerAsk ?? defaults.withOwnerAsk,
  };
}

/** The owner's phones for `tracker`: reporting devices of its provider, never itself. */
export function ownerPhones(tracker: TrackerRow, all: readonly TrackerRow[]): TrackerRow[] {
  return all.filter((t) => t.is_reporter && t.provider === tracker.provider && t.id !== tracker.id);
}

/** One of the owner's phones: a reporting device, or a device registered with the location module. */
export type OwnerPhone = Pick<TrackerRow, 'id' | 'last_fix_at'>;

/**
 * A phone's position: `tracker_id` is the phone's id, `fix_at` the time of the
 * phone's own location. `speed` is the speed the phone reported with it, in
 * meters per second, when it gave one (0 or more); null or absent otherwise.
 */
export type PhonePosition = Pick<FixRow, 'tracker_id' | 'fix_at' | 'latitude' | 'longitude'> & {
  speed?: number | null;
};

export type WithOwnerVerdict =
  /**
   * A phone position passes the test: the tracker is with the owner.
   * `rateMetersPerSecond` is the travel rate the allowance used for the first
   * `withOwnerSpeedSeconds` of the gap.
   */
  | { kind: 'with'; distanceMeters: number; dtSeconds: number; phoneAt: Date; rateMetersPerSecond: number }
  /** It fails, but a phone was live just before the fix and the hold has not run out. */
  | { kind: 'hold' }
  /** Not with the owner: open as usual. */
  | { kind: 'no' };

const MINUTE_MS = 60_000;

/** A neighbor farther than this in time says nothing about the phone's speed at P. */
export const PHONE_SPEED_NEIGHBOR_MS = 10 * MINUTE_MS;

type SpeedSettings = Pick<
  WithOwnerSettings,
  'withOwnerMeters' | 'withOwnerSpeed' | 'withOwnerSpeedFactor' | 'withOwnerSpeedCap' | 'withOwnerSpeedSeconds'
>;

/**
 * The with-owner allowance for a gap of `dtSeconds` when the phone was going
 * `phoneSpeed` meters per second:
 *
 *   rate      = max(withOwnerSpeed, withOwnerSpeedFactor * min(phoneSpeed, withOwnerSpeedCap))
 *   allowance = withOwnerMeters + rate * min(dt, withOwnerSpeedSeconds)
 *             + withOwnerSpeed * max(0, dt - withOwnerSpeedSeconds)
 *
 * A phone speed of 0 gives the flat `withOwnerMeters + withOwnerSpeed * dt`.
 */
export function withOwnerAllowance(
  settings: SpeedSettings,
  dtSeconds: number,
  phoneSpeed: number
): { meters: number; rateMetersPerSecond: number } {
  const speed = Number.isFinite(phoneSpeed) && phoneSpeed > 0 ? Math.min(phoneSpeed, settings.withOwnerSpeedCap) : 0;
  const rate = Math.max(settings.withOwnerSpeed, settings.withOwnerSpeedFactor * speed);
  const scaled = Math.min(dtSeconds, settings.withOwnerSpeedSeconds);
  const rest = Math.max(0, dtSeconds - settings.withOwnerSpeedSeconds);
  return {
    meters: settings.withOwnerMeters + rate * scaled + settings.withOwnerSpeed * rest,
    rateMetersPerSecond: rate,
  };
}

/**
 * How fast the phone was going around its position `p`, in meters per second:
 * the speed it reported with `p` when it gave one; else the distance to that
 * phone's position nearest in time to `p` (not `p` itself) over the time
 * between them, when that is more than 0 and at most 10 minutes; else 0.
 * `positions` may hold other phones' positions, which are ignored.
 */
export function phoneSpeedAt(p: PhonePosition, positions: readonly PhonePosition[]): number {
  if (typeof p.speed === 'number' && Number.isFinite(p.speed) && p.speed >= 0) return p.speed;
  const t = p.fix_at.getTime();
  let nearest: PhonePosition | null = null;
  let nearestMs = Infinity;
  for (const q of positions) {
    if (q === p || q.tracker_id !== p.tracker_id) continue;
    const ms = Math.abs(q.fix_at.getTime() - t);
    if (ms === 0) continue;
    if (ms < nearestMs) {
      nearest = q;
      nearestMs = ms;
    }
  }
  if (!nearest || nearestMs > PHONE_SPEED_NEIGHBOR_MS) return 0;
  return haversineMeters(p, nearest) / (nearestMs / 1000);
}

/**
 * Is the tracker with the owner at `fix`?
 *
 * For each phone take its position nearest in time to the fix (before or
 * after), within `withOwnerMinutes`; it passes when the distance is at most
 * the allowance for the gap and the phone's speed around that position
 * (withOwnerAllowance, phoneSpeedAt). When none passes, a phone with a
 * position in the `withOwnerMinutes` before the fix and none at or after it
 * (by its newest fix time, `last_fix_at`) is pending, and while one is pending
 * the verdict is `hold` until `withOwnerHoldMinutes` have passed since the fix
 * was first stored (`observed_at`).
 *
 * A phone position's time is its `fix_at`, the vendor's time for the phone's
 * own location; `observed_at` is never used for a phone.
 *
 * `phoneFixes` are the phones' stored fixes within `withOwnerMinutes` of the
 * fix, in any order; fixes of other trackers are ignored. Fixes up to 10
 * minutes beyond that window are used only as neighbors for a phone's speed. A phone may be one
 * of the location module's devices: its positions come in the same shape,
 * keyed by the phone's id (see conditions.ts).
 */
export function withOwnerVerdict(
  fix: Pick<FixRow, 'fix_at' | 'latitude' | 'longitude' | 'observed_at'>,
  phones: readonly OwnerPhone[],
  phoneFixes: readonly PhonePosition[],
  settings: Omit<WithOwnerSettings, 'withOwnerAsk'>,
  now: Date
): WithOwnerVerdict {
  if (!settings.withOwner) return { kind: 'no' };
  const t = fix.fix_at.getTime();
  const windowMs = settings.withOwnerMinutes * MINUTE_MS;

  let pending = false;
  for (const phone of phones) {
    const mine = phoneFixes.filter((f) => f.tracker_id === phone.id && Math.abs(f.fix_at.getTime() - t) <= windowMs);
    if (mine.length > 0) {
      const minDt = Math.min(...mine.map((f) => Math.abs(f.fix_at.getTime() - t)));
      // Equally near before and after: either may pass.
      for (const p of mine.filter((f) => Math.abs(f.fix_at.getTime() - t) === minDt)) {
        const dtSeconds = minDt / 1000;
        const distanceMeters = haversineMeters(p, fix);
        const allowance = withOwnerAllowance(settings, dtSeconds, phoneSpeedAt(p, phoneFixes));
        if (distanceMeters <= allowance.meters) {
          return { kind: 'with', distanceMeters, dtSeconds, phoneAt: p.fix_at, rateMetersPerSecond: allowance.rateMetersPerSecond };
        }
      }
    }
    const liveBefore = mine.some((f) => f.fix_at.getTime() < t);
    const nothingSince = phone.last_fix_at === null || phone.last_fix_at.getTime() < t;
    if (liveBefore && nothingSince) pending = true;
  }

  if (pending && now.getTime() - fix.observed_at.getTime() < settings.withOwnerHoldMinutes * MINUTE_MS) {
    return { kind: 'hold' };
  }
  return { kind: 'no' };
}
