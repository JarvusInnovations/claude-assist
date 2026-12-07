import { describe, expect, it } from 'bun:test';
import { estimateLocation, fixWeight, weightedGeometricMedian, type EstimateFix } from './estimate.js';
import { haversineMeters } from './rules.js';
import { at, north } from './test-helpers.js';
import type { ReporterClass } from './types.js';

const SETTINGS = { fallbackAccuracyMeters: 150, clusterMeters: 150, breakRun: 3 };

let seq = 0;
/** A fix `n` meters north and `e` meters east of 0,0 at hour `h`. */
function fix(h: number, n: number, e = 0, accuracy: number | null = 20, cls: ReporterClass = 'other'): EstimateFix {
  return {
    id: `fake-fix-${++seq}`,
    fix_at: at(h),
    latitude: north(n),
    longitude: north(e),
    accuracy_meters: accuracy,
    reporter_class: cls,
  };
}
const ids = (fixes: EstimateFix[]) => fixes.map((f) => f.id).sort();
const metersFromOrigin = (e: { latitude: number | null; longitude: number | null }) =>
  haversineMeters({ latitude: 0, longitude: 0 }, { latitude: e.latitude!, longitude: e.longitude! });

describe('weighted geometric median', () => {
  it('weights by 1 / max(accuracy, 10)^2', () => {
    expect(fixWeight(5, 150)).toBe(1 / 100);
    expect(fixWeight(20, 150)).toBe(1 / 400);
    expect(fixWeight(null, 150)).toBe(1 / 22_500);
  });

  it('one far outlier barely moves it, unlike a mean', () => {
    const pts = [0, 10, -10, 5].map((n) => ({ latitude: north(n), longitude: 0, weight: 1 }));
    pts.push({ latitude: north(5000), longitude: 0, weight: 1 });
    const m = weightedGeometricMedian(pts);
    expect(haversineMeters({ latitude: 0, longitude: 0 }, m)).toBeLessThan(15);
  });
});

describe('estimateLocation: the walk back', () => {
  it('a scatter with one far outlier lands near the cluster; the stray is skipped', () => {
    const cluster = [fix(10, 0), fix(9, 30, 20), fix(8, -25, 10), fix(7, 10, -30), fix(5, 20, 0)];
    const stray = fix(6, 3000);
    const e = estimateLocation([...cluster, stray], SETTINGS);
    expect(e.basis).toBe('median');
    expect(metersFromOrigin(e)).toBeLessThan(25);
    expect(e.used).toBe(5);
    expect(e.skipped).toBe(1);
    expect(e.skipped_fix_ids).toEqual([stray.id]);
    expect(e.episode_start).toEqual(at(5));
    expect(e.newest_fix_at).toEqual(at(10));
    expect(e.half_radius_meters).toBeGreaterThan(0);
    expect(e.half_radius_meters).toBeLessThan(40);
  });

  it('a fix fits within 3 x its own accuracy even beyond clusterMeters', () => {
    const e = estimateLocation([fix(3, 0), fix(2, 400, 0, 200), fix(1, 10)], SETTINGS);
    expect(e.used).toBe(3);
    expect(e.skipped).toBe(0);
  });

  it('three misses in a row end the walk, and older fixes are unused', () => {
    const recent = [fix(10, 0), fix(9, 10), fix(8, -10)];
    const misses = [fix(7, 2000), fix(6, 2100), fix(5, 1900)];
    const older = [fix(4, 0), fix(3, 5)]; // would fit, but lie before the break
    const e = estimateLocation([...recent, ...misses, ...older], SETTINGS);
    expect(e.used).toBe(3);
    expect(e.skipped).toBe(0);
    expect(e.used_fix_ids.sort()).toEqual(ids(recent));
    expect(e.episode_start).toEqual(at(8));
  });

  it('breakRun is a setting', () => {
    const fixes = [fix(10, 0), fix(9, 10), fix(8, 2000), fix(7, 5), fix(6, -5)];
    expect(estimateLocation(fixes, { ...SETTINGS, breakRun: 1 }).used).toBe(2);
    expect(estimateLocation(fixes, SETTINGS).used).toBe(4);
  });

  it('two well-separated clusters in time give the newer one', () => {
    const older = [0, 1, 2, 3, 4, 5].map((h) => fix(h, 0, 0));
    const newer = [10, 11, 12, 13].map((h) => fix(h, 5000, 5000));
    const e = estimateLocation([...older, ...newer], SETTINGS);
    expect(e.used_fix_ids.sort()).toEqual(ids(newer));
    expect(haversineMeters({ latitude: north(5000), longitude: north(5000) }, { latitude: e.latitude!, longitude: e.longitude! })).toBeLessThan(5);
    expect(e.episode_start).toEqual(at(10));
  });

  it('an own fix ends the walk: used when it fits, and nothing older is read', () => {
    const others = [fix(10, 0), fix(9, 10)];
    const ownFits = fix(8, 20, 0, 20, 'own');
    const beyond = [fix(7, 5), fix(6, -5)];
    const e = estimateLocation([...others, ownFits, ...beyond], SETTINGS);
    expect(e.used_fix_ids.sort()).toEqual(ids([...others, ownFits]));
    expect(e.basis).toBe('median');

    const ownFar = fix(8, 3000, 0, 20, 'own');
    const e2 = estimateLocation([fix(10, 0), fix(9, 10), fix(8.5, 5), ownFar, fix(7, 0)], SETTINGS);
    expect(e2.used).toBe(3);
    expect(e2.used_fix_ids).not.toContain(ownFar.id);
    expect(e2.skipped_fix_ids).not.toContain(ownFar.id);
  });

  it('an own fix newer than the rest is the estimate', () => {
    const own = fix(10, 300, 0, 15, 'own');
    const e = estimateLocation([own, fix(9, 0), fix(8, 10), fix(7, -10)], SETTINGS);
    expect(e).toMatchObject({ basis: 'own', used: 1, skipped: 0, half_radius_meters: 15 });
    expect(e.latitude).toBe(own.latitude);
    expect(e.used_fix_ids).toEqual([own.id]);
  });

  it('fewer than three fixes kept gives the newest, with basis "newest"', () => {
    const newest = fix(2, 40);
    const e = estimateLocation([fix(1, 0), newest], SETTINGS);
    expect(e).toMatchObject({ basis: 'newest', used: 2, latitude: newest.latitude, half_radius_meters: 20 });

    // Three fixes, but the walk keeps only two: still "newest".
    const e2 = estimateLocation([fix(3, 0), fix(2, 10), fix(1, 4000)], SETTINGS);
    expect(e2).toMatchObject({ basis: 'newest', used: 2, skipped: 1 });
  });

  it('no fixes: basis "none"', () => {
    expect(estimateLocation([], SETTINGS)).toMatchObject({ basis: 'none', latitude: null, used: 0 });
  });

  it('reads at most the newest 500', () => {
    const many = Array.from({ length: 600 }, (_, i) => fix(i / 10, i % 7));
    const e = estimateLocation(many, SETTINGS);
    expect(e.used).toBe(500);
    expect(e.episode_start).toEqual(at(10));
  });
});
