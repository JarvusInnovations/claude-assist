/**
 * Where it probably is (specs/modules/trackers.md, "Where it probably is").
 *
 * A thing away from its owner is found by strangers passing by, so its recent
 * fixes scatter around it. The estimate is the weighted geometric median of
 * the episode's fixes: weight 1 / max(accuracy, 10)^2, so a tight fix counts
 * for more and no single fix dominates; the median, not the mean, so one
 * far-off fix does not drag it. Pure: no I/O, no clock.
 */

import { haversineMeters, type Point } from './rules.js';
import type { ReporterClass } from './types.js';
import { weakTrailingOwnFixIds, type WeakFixSettings } from './weak-fix.js';

export interface EstimateFix {
  id: string;
  fix_at: Date;
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  reporter_class: ReporterClass;
  /** The allowlisted vendor fields; `advertised_rssi` is read to find weak trailing own fixes. */
  details?: Record<string, unknown> | null;
}

export type EstimateBasis =
  /** the weighted geometric median of three or more fixes kept by the walk */
  | 'median'
  /** the newest fix is an own fix: the owner's phone was beside it */
  | 'own'
  /** the walk kept fewer than three fixes: the newest one, said so */
  | 'newest'
  /** no fix in the window at all */
  | 'none';

export interface EstimateSettings {
  /** A fix fits within max(clusterMeters, 3 x its accuracy) of the cluster center. */
  clusterMeters: number;
  /** This many consecutive non-fitting fixes end the walk. */
  breakRun: number;
  /** Weak trailing own fixes are skipped like strays when on; absent is off. */
  weak?: WeakFixSettings;
}

export interface Estimate {
  basis: EstimateBasis;
  latitude: number | null;
  longitude: number | null;
  /**
   * The radius around the point that holds half of the fixes used. For a
   * one-fix answer (`own`, `newest`) it is that fix's accuracy.
   */
  half_radius_meters: number | null;
  /** The oldest fix the walk looked at and did not cut: used or skipped. */
  episode_start: Date | null;
  /** The newest fix in the window, even when it was skipped as weak trailing. */
  newest_fix_at: Date | null;
  /** How many fixes the point was computed from, and how many were skipped as strays. */
  used: number;
  skipped: number;
  /** Ids of the fixes used and skipped; every other fix in the window was cut. */
  used_fix_ids: string[];
  skipped_fix_ids: string[];
  /** The skipped fixes that were skipped as weak trailing own fixes; each is also in `skipped_fix_ids`. */
  weak_fix_ids: string[];
}

/** The newest fixes the estimate reads. */
export const EPISODE_CAP = 500;
const MIN_ACCURACY_METERS = 10;
const MIN_FIXES_FOR_MEDIAN = 3;

/** A fix's weight: 1 / max(accuracy, 10)^2. A fix with no accuracy counts as `fallbackAccuracy`. */
export function fixWeight(accuracyMeters: number | null, fallbackAccuracy: number): number {
  const acc = Math.max(accuracyMeters ?? fallbackAccuracy, MIN_ACCURACY_METERS);
  return 1 / (acc * acc);
}

/**
 * Weighted geometric median by Weiszfeld's iteration, on a local flat
 * projection around the weighted centroid (fine at the scale of a scatter).
 */
export function weightedGeometricMedian(points: Array<Point & { weight: number }>): Point {
  if (points.length === 0) throw new Error('weightedGeometricMedian needs at least one point');
  const totalW = points.reduce((s, p) => s + p.weight, 0);
  const lat0 = points.reduce((s, p) => s + p.latitude * p.weight, 0) / totalW;
  const lon0 = points.reduce((s, p) => s + p.longitude * p.weight, 0) / totalW;
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((lat0 * Math.PI) / 180) || 1e-9;
  const xy = points.map((p) => ({
    x: (p.longitude - lon0) * mPerDegLon,
    y: (p.latitude - lat0) * mPerDegLat,
    w: p.weight,
  }));

  let x = 0;
  let y = 0;
  for (let i = 0; i < 200; i++) {
    let nx = 0;
    let ny = 0;
    let denom = 0;
    for (const p of xy) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < 1e-6) continue;
      nx += (p.w * p.x) / d;
      ny += (p.w * p.y) / d;
      denom += p.w / d;
    }
    if (denom === 0) break;
    const moved = Math.hypot(nx / denom - x, ny / denom - y);
    x = nx / denom;
    y = ny / denom;
    if (moved < 0.01) break;
  }
  return { latitude: lat0 + y / mPerDegLat, longitude: lon0 + x / mPerDegLon };
}

/**
 * Where it probably is, from the fixes in a window (any order; the caller
 * applies `since`). The episode is found by walking back from the newest fix:
 *
 *   1. the cluster starts with the newest fix (that is not weak trailing, 6.);
 *   2. a fix FITS when its distance from the cluster center (the weighted
 *      geometric median of the fixes kept so far) is at most
 *      max(clusterMeters, 3 x its accuracy); a fix with no accuracy earns no
 *      allowance and must lie within clusterMeters;
 *   3. a fix that does not fit is skipped as a stray and the walk goes on;
 *   4. `breakRun` consecutive non-fitting fixes end the walk, and nothing at or
 *      before them is used (they are cut, not skipped);
 *   5. an own fix always ends the walk: it is used if it fits. When the newest
 *      fix is itself own, the estimate is that fix alone;
 *   6. with `weak.ignoreWeakOwnFixes`, a weak trailing own fix (judged against
 *      the own fixes in the window) is skipped like a stray: it neither starts
 *      nor ends the walk and does not count toward `breakRun`, and it is cut
 *      with a run of strays that reaches `breakRun`;
 *   7. at most the newest 500 fixes are read.
 */
export function estimateLocation(
  window: EstimateFix[],
  options: { fallbackAccuracyMeters: number } & EstimateSettings
): Estimate {
  const fixes = [...window]
    .sort((a, b) => b.fix_at.getTime() - a.fix_at.getTime())
    .slice(0, EPISODE_CAP);
  const newest = fixes[0];
  if (!newest) {
    return {
      basis: 'none',
      latitude: null,
      longitude: null,
      half_radius_meters: null,
      episode_start: null,
      newest_fix_at: null,
      used: 0,
      skipped: 0,
      used_fix_ids: [],
      skipped_fix_ids: [],
      weak_fix_ids: [],
    };
  }
  const weighted = (f: EstimateFix) => ({
    latitude: f.latitude,
    longitude: f.longitude,
    weight: fixWeight(f.accuracy_meters, options.fallbackAccuracyMeters),
  });

  const weakIds = options.weak?.ignoreWeakOwnFixes ? weakTrailingOwnFixIds(fixes, options.weak) : new Set<string>();
  // The walk starts at the newest fix that is not weak trailing. The oldest own
  // fix with an rssi never is, so one exists; were there none, skip nothing.
  let startIndex = fixes.findIndex((f) => !weakIds.has(f.id));
  if (startIndex < 0) {
    weakIds.clear();
    startIndex = 0;
  }
  const start = fixes[startIndex]!;

  const used: EstimateFix[] = [start];
  // Weak trailing fixes newer than the start are skipped.
  const skipped: EstimateFix[] = fixes.slice(0, startIndex);
  if (start.reporter_class !== 'own') {
    let center: Point = start;
    // Strays and weak trailing fixes since the last fit; only strays count toward breakRun.
    let run: EstimateFix[] = [];
    let misses = 0;
    for (const f of fixes.slice(startIndex + 1)) {
      if (weakIds.has(f.id)) {
        run.push(f);
        continue;
      }
      const allowance = Math.max(options.clusterMeters, 3 * (f.accuracy_meters ?? 0));
      const fits = haversineMeters(center, f) <= allowance;
      if (f.reporter_class === 'own') {
        // Strays pending before it stay skipped: their run did not reach breakRun.
        if (fits) used.push(f);
        break;
      }
      if (fits) {
        used.push(f);
        skipped.push(...run);
        run = [];
        misses = 0;
        center = weightedGeometricMedian(used.map(weighted));
        continue;
      }
      run.push(f);
      misses += 1;
      if (misses >= options.breakRun) {
        run = []; // cut, with everything older
        break;
      }
    }
    // Strays still pending when the window ran out were skipped, not cut.
    skipped.push(...run);
  }

  const oldest = [...used, ...skipped].reduce((a, b) => (b.fix_at < a.fix_at ? b : a));
  const common = {
    episode_start: oldest.fix_at,
    newest_fix_at: newest.fix_at,
    skipped: skipped.length,
    skipped_fix_ids: skipped.map((f) => f.id),
    weak_fix_ids: skipped.filter((f) => weakIds.has(f.id)).map((f) => f.id),
  };

  if (start.reporter_class === 'own' || used.length < MIN_FIXES_FOR_MEDIAN) {
    return {
      basis: start.reporter_class === 'own' ? 'own' : 'newest',
      latitude: start.latitude,
      longitude: start.longitude,
      half_radius_meters: start.accuracy_meters,
      used: used.length,
      used_fix_ids: used.map((f) => f.id),
      ...common,
    };
  }

  const point = weightedGeometricMedian(used.map(weighted));
  const distances = used.map((f) => haversineMeters(point, f)).sort((a, b) => a - b);
  return {
    basis: 'median',
    latitude: point.latitude,
    longitude: point.longitude,
    half_radius_meters: distances[Math.ceil(distances.length / 2) - 1]!,
    used: used.length,
    used_fix_ids: used.map((f) => f.id),
    ...common,
  };
}
