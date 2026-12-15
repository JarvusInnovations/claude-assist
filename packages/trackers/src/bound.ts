/**
 * The stranger-ping bound (specs/modules/trackers.md, "The bound").
 *
 * An other fix's position is the reporting phone's, and a phone hears a
 * tracker from farther off the weaker the signal is. So whether an other fix
 * still fits the tracker being at its anchor is tested against a distance
 * worked out for that fix from its signal reading and its accuracy:
 *
 *   bound = min(ceilingMeters, max(30 m, signalRange(rssi) + accuracy))
 *
 * A fix with no signal reading, or no accuracy, gets the ceiling. Pure: no
 * I/O, no clock.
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

/** The fields the bound reads. */
export interface BoundFix {
  accuracy_meters: number | null;
  details?: Record<string, unknown> | null;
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
  return Math.min(ceilingMeters, Math.max(BOUND_FLOOR_METERS, signalRangeMeters(rssi) + accuracy));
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
