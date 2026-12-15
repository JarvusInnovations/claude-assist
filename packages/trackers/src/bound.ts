/**
 * The stranger-ping bound (specs/modules/trackers.md, "The bound").
 *
 * An other fix's position is the reporting phone's, and a phone hears a
 * tracker from farther off the weaker the signal is. So whether an other fix
 * still fits the tracker being at its anchor is tested against a distance
 * worked out for that fix, in two parts:
 *
 *   signal = min(ceilingMeters, max(30 m, signalRange(rssi) + accuracy))
 *   bound  = signal + motion
 *
 * A fix with no signal reading, or no accuracy, has the ceiling as its signal
 * part. The motion part allows for the phone moving between hearing the
 * tracker (`discovery_timestamp`) and taking the fix's position. With a speed
 * and a course the fix is moved to where the phone was when it heard it, and
 * the motion part is only the uncertainty of that move (fixReach); without
 * them it is the whole distance the phone could have gone (lagMeters). The
 * ceiling caps the signal part only.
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
/** The share of a move's displacement taken as its error when the phone gave no speed or course accuracy. */
export const MOVE_ERROR_SHARE = 0.25;
/** Meters per degree of latitude (and of longitude at the equator), on the mean earth radius. */
const METERS_PER_DEGREE = (6_371_008.8 * Math.PI) / 180;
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

/** A fix the reach is worked out for: the bound's fields plus its position. */
export interface ReachFix extends BoundFix {
  latitude: number;
  longitude: number;
}

/** Where a fix is tested from, and the bound it is tested against. */
export interface FixReach {
  point: { latitude: number; longitude: number };
  boundMeters: number;
  /** How far the fix was moved for the phone's motion; 0 when it was not. */
  movedMeters: number;
}

/** A `details` value when it is a finite number at or above 0 (a phone's -1 is "unknown"); else null. */
function known(fix: BoundFix, key: string): number | null {
  const v = fix.details?.[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Seconds from the fix time to when the phone heard the tracker
 * (`discovery_timestamp`): positive when it heard it after taking the
 * position. Null with no discovery time or no fix time.
 */
export function lagSeconds(fix: BoundFix): number | null {
  const discovered = fix.details?.discovery_timestamp;
  if (!fix.fix_at || typeof discovered !== 'number' || !Number.isFinite(discovered) || discovered <= 0) return null;
  return (discovered - fix.fix_at.getTime()) / 1000;
}

/**
 * How far the reporting phone may have moved between hearing the tracker and
 * taking the fix's position, when where it went is unknown: |lag| x speed,
 * with `UNKNOWN_SPEED_MPS` when the phone gave no speed. 0 with no discovery
 * time.
 */
export function lagMeters(fix: BoundFix): number {
  const lag = lagSeconds(fix);
  if (lag === null) return 0;
  return Math.abs(lag) * (known(fix, 'speed') ?? UNKNOWN_SPEED_MPS);
}

/**
 * The signal part of the bound: how far from the tracker the phone can have
 * been when it heard it, min(ceiling, max(30, range(rssi) + accuracy)), or the
 * ceiling with no signal reading or no accuracy. When `ceilingMeters` is below
 * the floor it is the signal part for every fix.
 */
export function signalBoundMeters(fix: BoundFix, ceilingMeters: number): number {
  const rssi = advertisedRssi(fix);
  const accuracy = fix.accuracy_meters;
  if (rssi === null || accuracy === null || !Number.isFinite(accuracy) || accuracy < 0) return ceilingMeters;
  return Math.min(ceilingMeters, Math.max(BOUND_FLOOR_METERS, signalRangeMeters(rssi) + accuracy));
}

/**
 * Where `fix` is tested from and its bound. With a speed, a course and a
 * discovery time the position is moved `speed x lag` along the course
 * (degrees clockwise from north) to where the phone was when it heard the
 * tracker, and the motion part is the move's uncertainty:
 * hypot(speedAccuracy x |lag|, displacement x courseAccuracy in radians), each
 * term `MOVE_ERROR_SHARE` of the displacement when the phone gave no accuracy
 * for it. Otherwise the fix stays where it is and the motion part is
 * lagMeters. Either way the motion part is added after the ceiling.
 */
export function fixReach(fix: ReachFix, ceilingMeters: number): FixReach {
  const signal = signalBoundMeters(fix, ceilingMeters);
  const lag = lagSeconds(fix);
  const speed = known(fix, 'speed');
  const course = known(fix, 'course');
  if (lag === null || speed === null || course === null) {
    return { point: { latitude: fix.latitude, longitude: fix.longitude }, boundMeters: signal + lagMeters(fix), movedMeters: 0 };
  }
  const along = speed * lag;
  const rad = (course * Math.PI) / 180;
  const north = along * Math.cos(rad);
  const east = along * Math.sin(rad);
  const point = {
    latitude: fix.latitude + north / METERS_PER_DEGREE,
    longitude: fix.longitude + east / (METERS_PER_DEGREE * Math.cos((fix.latitude * Math.PI) / 180)),
  };
  const displacement = Math.abs(along);
  const speedAccuracy = known(fix, 'speed_accuracy');
  const courseAccuracy = known(fix, 'course_accuracy');
  const speedError = speedAccuracy !== null ? speedAccuracy * Math.abs(lag) : MOVE_ERROR_SHARE * displacement;
  const courseError = courseAccuracy !== null ? displacement * ((courseAccuracy * Math.PI) / 180) : MOVE_ERROR_SHARE * displacement;
  return { point, boundMeters: signal + Math.hypot(speedError, courseError), movedMeters: displacement };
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
 * The bound of a fix left where it was reported: the signal part plus the
 * whole lag allowance. fixReach is the full test; this is for a fix whose
 * position is used as it is (the oldest-fix anchor's radius).
 */
export function fixBoundMeters(fix: BoundFix, ceilingMeters: number): number {
  return signalBoundMeters(fix, ceilingMeters) + lagMeters(fix);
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
