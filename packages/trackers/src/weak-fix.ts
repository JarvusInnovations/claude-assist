/**
 * Weak trailing own fixes (specs/modules/trackers.md, "Whose phone reported it").
 *
 * A fix's position is the reporting phone's, not the tracker's. When an owner
 * walks away from a tracker that stays put, the phone hears one last faint
 * advertisement and reports the tracker where the phone now is, with the
 * phone's small accuracy radius. Such a fix is told apart by its signal: weak
 * (`advertised_rssi` at or below `weakRssi`) right after own fixes that were
 * clearly stronger. Pure: no I/O, no clock.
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
}

export interface WeakFixSettings extends WeakFixThresholds {
  /** false turns the whole behavior off. */
  ignoreWeakOwnFixes: boolean;
}

/** How many own fixes just before a fix are compared with it. */
export const WEAK_LOOKBACK = 3;

/** The four settings for a tracker: its entry's values, else the defaults. */
export function weakFixSettings(entry: TrackerRuleEntry | null, defaults: RulesDefaults): WeakFixSettings {
  return {
    ignoreWeakOwnFixes: entry?.ignoreWeakOwnFixes ?? defaults.ignoreWeakOwnFixes,
    weakRssi: entry?.weakRssi ?? defaults.weakRssi,
    weakDropDb: entry?.weakDropDb ?? defaults.weakDropDb,
    weakWindowMinutes: entry?.weakWindowMinutes ?? defaults.weakWindowMinutes,
  };
}

/** A fix's `advertised_rssi` when it is a finite number, else null. */
export function advertisedRssi(fix: Pick<RssiFix, 'details'>): number | null {
  const v = fix.details?.advertised_rssi;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * True when `fix` is a weak trailing own fix: an own fix whose numeric
 * `advertised_rssi` is at or below `weakRssi`, and where, among the up to three
 * own fixes just before it that carry a numeric rssi and are at most
 * `weakWindowMinutes` older, at least one is stronger by `weakDropDb` or more.
 * With no such earlier fix it is not: a lone weak fix may be all there is.
 * `earlierOwnFixes` may hold any fixes in any order; only own fixes strictly
 * older than `fix` are read.
 */
export function isWeakTrailingOwnFix(
  fix: RssiFix,
  earlierOwnFixes: readonly RssiFix[],
  opts: WeakFixThresholds
): boolean {
  if (fix.reporter_class !== 'own') return false;
  const rssi = advertisedRssi(fix);
  if (rssi === null || rssi > opts.weakRssi) return false;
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
