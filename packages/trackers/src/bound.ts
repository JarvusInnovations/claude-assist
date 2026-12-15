/**
 * The stranger-ping bound (specs/modules/trackers.md, "The bound").
 *
 * An other fix's position is the reporting phone's, and a phone hears a
 * tracker from farther off the weaker the signal is. So whether an other fix
 * still fits the tracker being at its anchor is tested against a distance
 * worked out for that fix from its signal reading and its accuracy:
 *
 *   bound = min(ceilingMeters, max(30 m, signalRange(rssi) + accuracy + lag))
 *
 * where lag allows for the phone having moved between hearing the tracker
 * (`discovery_timestamp`) and taking the fix's position. A fix with no signal
 * reading, or no accuracy, gets the ceiling.
 *
 * The anchor is a point plus a radius (anchorRadiusMeters): how far the
 * tracker may really be from the point. A fix fits the anchor when the two
 * circles touch: distance <= bound + radius. Pure: no I/O, no clock.
 */

import type { RulesDefaults, TrackerRuleEntry } from './types.js';
import { advertisedRssi } from './weak-fix.js';

/** No bound is smaller than this: GPS scatter alone reaches it. */
export const BOUND_FLOOR_METERS = 30;
/** At or above this signal (dBm) the phone was right beside the tracker. */
export const STRONG_RSSI = -60;
/** At or below this signal (dBm) the phone may have been as far as it can hear. */
export const FAINT_RSSI = -100;
/** How far off the phone may be at `STRONG_RSSI` or stronger. */
export const STRONG_RANGE_METERS = 20;
/** How far off the phone may be at `FAINT_RSSI` or weaker. */
export const FAINT_RANGE_METERS = 185;
/** Meters added per dB weaker than `STRONG_RSSI`: 4.125. */
export const RANGE_METERS_PER_DB = (FAINT_RANGE_METERS - STRONG_RANGE_METERS) / (STRONG_RSSI - FAINT_RSSI);

/** Assumed speed (m/s) of a reporting phone that did not say, for the lag allowance. */
export const UNKNOWN_SPEED_MPS = 3;
/** The smallest anchor radius. */
export const ANCHOR_RADIUS_FLOOR_METERS = 15;
/** What one own fix is worth as an anchor: the radius of an anchor built on one. */
export const OWN_FIX_RADIUS_METERS = 30;

/** The fields the bound reads. */
export interface BoundFix {
  accuracy_meters: number | null;
  details?: Record<string, unknown> | null;
  /** The fix time; with `details.discovery_timestamp` it gives the lag. */
  fix_at?: Date;
}

/**
 * How far the reporting phone may have moved between hearing the tracker and
 * taking the fix's position: |fix_at - discovery_timestamp| x speed, with
 * `UNKNOWN_SPEED_MPS` when the phone gave no speed (negative or missing). 0
 * with no discovery time.
 */
export function lagMeters(fix: BoundFix): number {
  const discovered = fix.details?.discovery_timestamp;
  if (!fix.fix_at || typeof discovered !== 'number' || !Number.isFinite(discovered) || discovered <= 0) return 0;
  const seconds = Math.abs(fix.fix_at.getTime() - discovered) / 1000;
  const v = fix.details?.speed;
  const speed = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : UNKNOWN_SPEED_MPS;
  return seconds * speed;
}

/**
 * How far from the tracker a phone hearing it at `rssi` dBm may have been:
 * 20 m at -60 or stronger, rising linearly to 185 m at -100 or weaker.
 */
export function signalRangeMeters(rssi: number): number {
  if (rssi >= STRONG_RSSI) return STRONG_RANGE_METERS;
  if (rssi <= FAINT_RSSI) return FAINT_RANGE_METERS;
  return STRONG_RANGE_METERS + (STRONG_RSSI - rssi) * RANGE_METERS_PER_DB;
}

/**
 * The distance from the anchor beyond which `fix` says the tracker is no
 * longer there. When `ceilingMeters` is below the floor it is the bound for
 * every fix.
 */
export function fixBoundMeters(fix: BoundFix, ceilingMeters: number): number {
  const rssi = advertisedRssi(fix);
  const accuracy = fix.accuracy_meters;
  if (rssi === null || accuracy === null || !Number.isFinite(accuracy) || accuracy < 0) return ceilingMeters;
  return Math.min(ceilingMeters, Math.max(BOUND_FLOOR_METERS, signalRangeMeters(rssi) + accuracy + lagMeters(fix)));
}

/**
 * The radius of an anchor that is the median `point` of `ownFixes`:
 * max(15 m, 30 m / sqrt(n), the median distance of the fixes from the point).
 * One own fix gives 30 m; consistent fixes shrink it to the floor; scattered
 * ones hold it open. The fixes' accuracy is not read: an owner's phone at rest
 * repeats one cached position with a coarse accuracy.
 */
export function anchorRadiusMeters(
  point: { latitude: number; longitude: number },
  ownFixes: readonly { latitude: number; longitude: number }[],
  distance: (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) => number
): number {
  const n = ownFixes.length;
  if (n === 0) return OWN_FIX_RADIUS_METERS;
  const spread = medianOf(ownFixes.map((f) => distance(f, point)));
  return Math.max(ANCHOR_RADIUS_FLOOR_METERS, OWN_FIX_RADIUS_METERS / Math.sqrt(n), spread);
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * A tracker's ceiling: its entry's `ceilingMeters`, else the entry's
 * `jitterMeters` (the old name), else the defaults' (where the parser has
 * already read a `defaults.jitterMeters` into `ceilingMeters`).
 */
export function ceilingFor(
  entry: Pick<TrackerRuleEntry, 'ceilingMeters' | 'jitterMeters'> | null,
  defaults: Pick<RulesDefaults, 'ceilingMeters'>
): number {
  return entry?.ceilingMeters ?? entry?.jitterMeters ?? defaults.ceilingMeters;
}
