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
  /** Travel allowance: meters per second between the two times. */
  withOwnerSpeed: number;
  /** How long an open waits for a fresher phone position; 0 turns the hold off. */
  withOwnerHoldMinutes: number;
  /** Ask the location module's devices for a fresh position before alarming. */
  withOwnerAsk: boolean;
}

/** The six settings for a tracker: its entry's values, else the defaults. */
export function withOwnerSettings(entry: TrackerRuleEntry | null, defaults: RulesDefaults): WithOwnerSettings {
  return {
    withOwner: entry?.withOwner ?? defaults.withOwner,
    withOwnerMeters: entry?.withOwnerMeters ?? defaults.withOwnerMeters,
    withOwnerMinutes: entry?.withOwnerMinutes ?? defaults.withOwnerMinutes,
    withOwnerSpeed: entry?.withOwnerSpeed ?? defaults.withOwnerSpeed,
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

/** A phone's position: `tracker_id` is the phone's id, `fix_at` the time of the phone's own location. */
export type PhonePosition = Pick<FixRow, 'tracker_id' | 'fix_at' | 'latitude' | 'longitude'>;

export type WithOwnerVerdict =
  /** A phone position passes the test: the tracker is with the owner. */
  | { kind: 'with'; distanceMeters: number; dtSeconds: number; phoneAt: Date }
  /** It fails, but a phone was live just before the fix and the hold has not run out. */
  | { kind: 'hold' }
  /** Not with the owner: open as usual. */
  | { kind: 'no' };

const MINUTE_MS = 60_000;

/**
 * Is the tracker with the owner at `fix`?
 *
 * For each phone take its position nearest in time to the fix (before or
 * after), within `withOwnerMinutes`; it passes when the distance is at most
 * `withOwnerMeters + withOwnerSpeed * dt`. When none passes, a phone with a
 * position in the `withOwnerMinutes` before the fix and none at or after it
 * (by its newest fix time, `last_fix_at`) is pending, and while one is pending
 * the verdict is `hold` until `withOwnerHoldMinutes` have passed since the fix
 * was first stored (`observed_at`).
 *
 * A phone position's time is its `fix_at`, the vendor's time for the phone's
 * own location; `observed_at` is never used for a phone.
 *
 * `phoneFixes` are the phones' stored fixes within `withOwnerMinutes` of the
 * fix, in any order; fixes of other trackers are ignored. A phone may be one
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
        if (distanceMeters <= settings.withOwnerMeters + settings.withOwnerSpeed * dtSeconds) {
          return { kind: 'with', distanceMeters, dtSeconds, phoneAt: p.fix_at };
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
