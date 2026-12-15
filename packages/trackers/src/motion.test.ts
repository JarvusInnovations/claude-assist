import { describe, expect, it } from 'bun:test';
import {
  APART_WINDOW_MINUTES,
  initialBearingDegrees,
  isApart,
  trackerMotion,
  type MotionFix,
  type MotionSettings,
} from './motion.js';
import { DEFAULT_RULES_DEFAULTS } from './types.js';
import { weakFixSettings } from './weak-fix.js';

// Synthetic coordinates only: a point in open ocean, offsets in meters.
const ORIGIN = { latitude: 10, longitude: 20 };
const M_PER_DEG_LAT = 111_195;
const NOW = new Date('2026-03-01T12:00:00Z');
const MIN = 60_000;

function at(north: number, east: number) {
  return {
    latitude: ORIGIN.latitude + north / M_PER_DEG_LAT,
    longitude: ORIGIN.longitude + east / (M_PER_DEG_LAT * Math.cos((ORIGIN.latitude * Math.PI) / 180)),
  };
}

let seq = 0;
function fix(
  minutesAgo: number,
  north: number,
  east: number,
  over: Partial<MotionFix> = {}
): MotionFix {
  seq += 1;
  return {
    id: `fake-fix-${seq}`,
    fix_at: new Date(NOW.getTime() - minutesAgo * MIN),
    ...at(north, east),
    accuracy_meters: 10,
    source: 'poll',
    reporter_class: 'other',
    details: {},
    ...over,
  };
}

const settings = (over: Partial<MotionSettings> = {}): MotionSettings => ({
  ceilingMeters: DEFAULT_RULES_DEFAULTS.ceilingMeters,
  weak: weakFixSettings(null, DEFAULT_RULES_DEFAULTS),
  ...over,
});

/** A parked tracker heard by passing phones: positions scattered up to `radius` around the origin. */
function parkedScatter(radius: number, count = 12): MotionFix[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i * 137.5 * Math.PI) / 180;
    return fix(58 - i * 5, Math.cos(angle) * radius, Math.sin(angle) * radius);
  });
}

describe('initialBearingDegrees', () => {
  it('reads north as 0, east as 90, south as 180, west as 270', () => {
    expect(initialBearingDegrees(at(0, 0), at(1000, 0))).toBeCloseTo(0, 0);
    expect(initialBearingDegrees(at(0, 0), at(0, 1000))).toBeCloseTo(90, 0);
    expect(initialBearingDegrees(at(0, 0), at(-1000, 0))).toBeCloseTo(180, 0);
    expect(initialBearingDegrees(at(0, 0), at(0, -1000))).toBeCloseTo(270, 0);
  });
});

describe('isApart', () => {
  it('needs the two bound circles not to touch', () => {
    // No signal reading: each bound is the ceiling, 75 m.
    expect(isApart(fix(10, 0, 0), fix(5, 140, 0), 75)).toBe(false);
    expect(isApart(fix(10, 0, 0), fix(5, 160, 0), 75)).toBe(true);
  });

  it('uses each fix own bound: a strong precise fix is a small circle', () => {
    const strong = { details: { advertised_rssi: -55 } }; // range 20 + accuracy 10 -> floor 30
    expect(isApart(fix(10, 0, 0, strong), fix(5, 70, 0, strong), 75)).toBe(true);
    expect(isApart(fix(10, 0, 0, strong), fix(5, 55, 0, strong), 75)).toBe(false);
  });

  it('is not apart beyond the window, out of order, or at an implausible speed', () => {
    expect(isApart(fix(APART_WINDOW_MINUTES + 1, 0, 0), fix(0, 1000, 0), 75)).toBe(false);
    expect(isApart(fix(0, 1000, 0), fix(5, 0, 0), 75)).toBe(false);
    // 20 km in 2 minutes is 167 m/s.
    expect(isApart(fix(2, 0, 0), fix(0, 20_000, 0), 75)).toBe(false);
  });
});

describe('trackerMotion: moving versus scatter', () => {
  it('a parked tracker whose fixes scatter within their bounds is not moving', () => {
    const m = trackerMotion(parkedScatter(70), NOW, settings());
    expect(m.moving).toBe(false);
    expect(m.trail).toEqual([]);
    expect(m.speed_mps).toBeNull();
    expect(m.heading_degrees).toBeNull();
    expect(m.newest_fix_at).toEqual(new Date(NOW.getTime() - 3 * MIN));
  });

  it('a parked car heard from the street (ceiling 200, scatter to 140 m) is not moving', () => {
    const faint = parkedScatter(140).map((f) => ({ ...f, details: { advertised_rssi: -98 } }));
    expect(trackerMotion(faint, NOW, settings({ ceilingMeters: 200 })).moving).toBe(false);
  });

  it('one stray report far off, newest, does not make it moving', () => {
    const fixes = [...parkedScatter(40), fix(1, 600, 0)];
    expect(trackerMotion(fixes, NOW, settings()).moving).toBe(false);
  });

  it('one stray report followed by a fix back at the spot is not moving', () => {
    const fixes = [...parkedScatter(40, 10), fix(4, 600, 0), fix(1, 10, 5)];
    expect(trackerMotion(fixes, NOW, settings()).moving).toBe(false);
  });

  it('a drive north at 15 m/s is moving, heading north, at about 15 m/s from the fixes', () => {
    const fixes = [0, 1, 2, 3, 4, 5].map((k) => fix(15 - k * 3, k * 3 * 60 * 15, 0));
    const m = trackerMotion(fixes, NOW, settings());
    expect(m.moving).toBe(true);
    expect(m.speed_source).toBe('fixes');
    expect(m.speed_mps!).toBeCloseTo(15, 0);
    expect(m.heading_degrees!).toBeCloseTo(0, 0);
    expect(m.trail.map((p) => p.id)).toEqual(fixes.map((f) => f.id));
  });

  it('a walk east at 1.4 m/s with fixes every 5 minutes is moving', () => {
    const fixes = [0, 1, 2, 3].map((k) => fix(15 - k * 5, 0, k * 5 * 60 * 1.4));
    const m = trackerMotion(fixes, NOW, settings());
    expect(m.moving).toBe(true);
    expect(m.heading_degrees!).toBeCloseTo(90, 0);
  });

  it('needs two fixes away: the first fix away alone is not yet moving', () => {
    const fixes = [...parkedScatter(30), fix(2, 500, 0)];
    expect(trackerMotion(fixes, NOW, settings()).moving).toBe(false);
    expect(trackerMotion([...fixes, fix(0, 900, 0)], NOW, settings()).moving).toBe(true);
  });

  it('a drive that ended with the newest fix over 15 minutes old is not moving', () => {
    const fixes = [0, 1, 2, 3].map((k) => fix(40 - k * 3, k * 2700, 0));
    const m = trackerMotion(fixes, NOW, settings());
    expect(m.moving).toBe(false);
    expect(m.newest_fix_at).toEqual(fixes[3]!.fix_at);
  });

  it('jumps at an implausible speed are not moving', () => {
    const fixes = [0, 1, 2, 3, 4].map((k) => fix(10 - k * 2, k % 2 === 0 ? 0 : 30_000, 0));
    expect(trackerMotion(fixes, NOW, settings()).moving).toBe(false);
  });

  it('an owner walking away from a parked tracker (weak trailing own fixes) is not moving', () => {
    const own = (minutesAgo: number, north: number, details: Record<string, unknown>) =>
      fix(minutesAgo, north, 0, { reporter_class: 'own', details });
    const fixes = [
      own(30, 0, { advertised_rssi: -60, speed: 0 }),
      own(20, 5, { advertised_rssi: -62, speed: 0 }),
      own(10, 300, { advertised_rssi: -95, speed: 1.4 }),
      own(5, 650, { advertised_rssi: -96, speed: 1.4 }),
      own(1, 900, { advertised_rssi: -97, speed: 1.4 }),
    ];
    expect(trackerMotion(fixes, NOW, settings()).moving).toBe(false);
    const off = settings({ weak: { ...weakFixSettings(null, DEFAULT_RULES_DEFAULTS), ignoreWeakOwnFixes: false } });
    expect(trackerMotion(fixes, NOW, off).moving).toBe(true);
  });

  it('leaves fixes older than an hour out of the trail', () => {
    const old = fix(70, -5000, 0);
    const fixes = [old, ...[0, 1, 2, 3].map((k) => fix(12 - k * 4, k * 2000, 0))];
    const m = trackerMotion(fixes, NOW, settings());
    expect(m.moving).toBe(true);
    expect(m.trail.map((p) => p.id)).not.toContain(old.id);
    expect(m.trail).toHaveLength(4);
  });

  it('an empty window answers not moving with no newest fix', () => {
    expect(trackerMotion([fix(90, 0, 0)], NOW, settings())).toMatchObject({ moving: false, newest_fix_at: null });
  });
});

describe('trackerMotion: speed', () => {
  const drive = (over: (k: number) => Partial<MotionFix> = () => ({})) =>
    [0, 1, 2, 3, 4].map((k) => fix(12 - k * 3, k * 3 * 60 * 15, 0, over(k)));

  it('uses the mean of the own phone speeds in the window when there are any', () => {
    const fixes = drive((k) => (k >= 3 ? { reporter_class: 'own', details: { advertised_rssi: -60, speed: 12 + k } } : {}));
    const m = trackerMotion(fixes, NOW, settings());
    expect(m.speed_source).toBe('own-phone');
    expect(m.speed_mps!).toBeCloseTo(15.5, 5);
  });

  it('never uses a stranger phone speed', () => {
    const fixes = drive(() => ({ details: { speed: 40 } }));
    const m = trackerMotion(fixes, NOW, settings());
    expect(m.speed_source).toBe('fixes');
    expect(m.speed_mps!).toBeCloseTo(15, 0);
  });

  it('ignores an own speed of -1 (unknown) and a history fix', () => {
    const fixes = drive((k) =>
      k === 4 ? { reporter_class: 'own', details: { advertised_rssi: -60, speed: -1 } } : k === 3 ? { source: 'history', reporter_class: 'unknown' } : {}
    );
    expect(trackerMotion(fixes, NOW, settings()).speed_source).toBe('fixes');
  });

  it('the speed window is the 15 minutes before the newest fix: an early slow leg does not drag it', () => {
    // 40 minutes ago to 20 minutes ago at 1 m/s, then 15 m/s.
    const slow = [0, 1, 2, 3, 4].map((k) => fix(40 - k * 5, k * 300, 0));
    const fast = [1, 2, 3, 4, 5].map((k) => fix(20 - k * 4, 1200 + k * 240 * 15, 0));
    const m = trackerMotion([...slow, ...fast], NOW, settings());
    expect(m.moving).toBe(true);
    expect(m.speed_mps!).toBeCloseTo(15, 0);
    expect(m.trail).toHaveLength(10);
  });
});
