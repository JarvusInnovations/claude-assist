/**
 * Weak trailing own fixes (specs/modules/trackers.md, "Whose phone reported it").
 *
 * A fix's position is the reporting phone's, not the tracker's. When an owner
 * walks away from a tracker that stays put, the phone hears one last faint
 * advertisement and reports the tracker where the phone now is, with the
 * phone's small accuracy radius. Such a fix is told apart two ways: by its
 * signal, weak (`advertised_rssi` at or below `weakRssi`) right after own
 * fixes that were clearly stronger; or by its motion, taken while the phone
 * was moving (`speed` at or above `movingSpeed`) with no signal reading or a
 * weak one. The vendor sends `advertised_rssi` 0 when it has no reading, so 0
 * or above is no reading. Pure: no I/O, no clock.
 */

import type { ReporterClass, RulesDefaults, TrackerRuleEntry } from './types.js';

/** The fields the test reads. */
export interface RssiFix {
  fix_at: Date;
  reporter_class: ReporterClass;
  details?: Record<string, unknown> | null;
}

export interface WeakFixThresholds {
  /** At or below this `advertised_rssi` (dBm) a fix is weak. */
  weakRssi: number;
  /** An earlier own fix must be stronger by at least this many dB. */
  weakDropDb: number;
  /** Earlier own fixes compared are at most this many minutes older. */
  weakWindowMinutes: number;
  /** At or above this `speed` (meters per second) the reporting phone was moving. */
  movingSpeed: number;
}

export interface WeakFixSettings extends WeakFixThresholds {
  /** false turns the whole behavior off. */
  ignoreWeakOwnFixes: boolean;
}

/** How many own fixes just before a fix are compared with it. */
export const WEAK_LOOKBACK = 3;

/** The five settings for a tracker: its entry's values, else the defaults. */
export function weakFixSettings(entry: TrackerRuleEntry | null, defaults: RulesDefaults): WeakFixSettings {
  return {
    ignoreWeakOwnFixes: entry?.ignoreWeakOwnFixes ?? defaults.ignoreWeakOwnFixes,
    weakRssi: entry?.weakRssi ?? defaults.weakRssi,
    weakDropDb: entry?.weakDropDb ?? defaults.weakDropDb,
    weakWindowMinutes: entry?.weakWindowMinutes ?? defaults.weakWindowMinutes,
    movingSpeed: entry?.movingSpeed ?? defaults.movingSpeed,
  };
}

/**
 * A fix's signal reading: its `advertised_rssi` when that is a finite number
 * below 0, else null. The vendor sends 0 when it has no reading.
 */
export function advertisedRssi(fix: Pick<RssiFix, 'details'>): number | null {
  const v = fix.details?.advertised_rssi;
  return typeof v === 'number' && Number.isFinite(v) && v < 0 ? v : null;
}

/** True when the reporting phone was moving: `speed` a number at or above `movingSpeed`. */
export function isMoving(fix: Pick<RssiFix, 'details'>, movingSpeed: number): boolean {
  const v = fix.details?.speed;
  return typeof v === 'number' && Number.isFinite(v) && v >= movingSpeed;
}

/**
 * True when `fix` is a weak trailing own fix, in either of two cases:
 *
 *   1. its signal reading is at or below `weakRssi`, and among the up to three
 *      own fixes just before it that have a signal reading and are at most
 *      `weakWindowMinutes` older, at least one is stronger by `weakDropDb` or
 *      more (a faint report after stronger ones);
 *   2. it is moving, with no signal reading or one at or below `weakRssi` (a
 *      phone passing by, or walking away, that did not hear it well).
 *
 * Otherwise it is not: a lone weak fix that is not moving may be all there
 * is. `earlierOwnFixes` may hold any fixes in any order; only own fixes
 * strictly older than `fix` are read.
 */
export function isWeakTrailingOwnFix(
  fix: RssiFix,
  earlierOwnFixes: readonly RssiFix[],
  opts: WeakFixThresholds
): boolean {
  if (fix.reporter_class !== 'own') return false;
  const rssi = advertisedRssi(fix);
  const weak = rssi !== null && rssi <= opts.weakRssi;
  if ((rssi === null || weak) && isMoving(fix, opts.movingSpeed)) return true;
  if (rssi === null || !weak) return false;
  const t = fix.fix_at.getTime();
  const windowMs = opts.weakWindowMinutes * 60_000;
  const before = earlierOwnFixes
    .filter((e) => e.reporter_class === 'own' && e.fix_at.getTime() < t && advertisedRssi(e) !== null)
    .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime())
    .slice(0, WEAK_LOOKBACK)
    .filter((e) => t - e.fix_at.getTime() <= windowMs);
  return before.some((e) => advertisedRssi(e)! - rssi >= opts.weakDropDb);
}

/**
 * The ids of the weak trailing own fixes in `fixes`, each judged against the
 * own fixes before it in the same list.
 */
export function weakTrailingOwnFixIds<T extends RssiFix & { id: string }>(
  fixes: readonly T[],
  opts: WeakFixThresholds
): Set<string> {
  const own = fixes.filter((f) => f.reporter_class === 'own');
  const weak = new Set<string>();
  for (const f of own) if (isWeakTrailingOwnFix(f, own, opts)) weak.add(f.id);
  return weak;
}
