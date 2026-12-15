import { describe, expect, it } from 'bun:test';
import { advertisedRssi, isMoving, isWeakTrailingOwnFix, weakTrailingOwnFixIds, type RssiFix } from './weak-fix.js';
import { T0 } from './test-helpers.js';
import type { ReporterClass } from './types.js';

const OPTS = { weakRssi: -88, weakDropDb: 10, weakWindowMinutes: 30, movingSpeed: 1 };
const MINUTE = 60_000;

/** An own fix `minutes` after T0 with the given advertised_rssi and speed (each omitted when undefined). */
function f(minutes: number, rssi?: unknown, cls: ReporterClass = 'own', speed?: unknown): RssiFix {
  return {
    fix_at: new Date(T0.getTime() + minutes * MINUTE),
    reporter_class: cls,
    details: {
      ...(rssi === undefined ? {} : { advertised_rssi: rssi }),
      ...(speed === undefined ? {} : { speed }),
    },
  };
}

describe('isWeakTrailingOwnFix', () => {
  it('strong, strong, strong, then weak within the window: weak trailing', () => {
    const earlier = [f(0, -60), f(5, -62), f(10, -58)];
    expect(isWeakTrailingOwnFix(f(15, -92), earlier, OPTS)).toBe(true);
    // At the threshold exactly, and a drop of exactly weakDropDb.
    expect(isWeakTrailingOwnFix(f(15, -88), earlier, OPTS)).toBe(true);
    expect(isWeakTrailingOwnFix(f(15, -90), [f(10, -80)], OPTS)).toBe(true);
  });

  it('the same rssi sequence two hours apart: not weak trailing', () => {
    const earlier = [f(0, -60), f(120, -62), f(240, -58)];
    expect(isWeakTrailingOwnFix(f(360, -92), earlier, OPTS)).toBe(false);
  });

  it('a weak fix with no earlier own fix: not weak trailing', () => {
    expect(isWeakTrailingOwnFix(f(15, -95), [], OPTS)).toBe(false);
    // Only later fixes, or only other fixes, are not earlier own fixes.
    expect(isWeakTrailingOwnFix(f(15, -95), [f(20, -60), f(10, -60, 'other')], OPTS)).toBe(false);
  });

  it('a weak fix after equally weak fixes: not weak trailing', () => {
    expect(isWeakTrailingOwnFix(f(15, -92), [f(0, -91), f(5, -93), f(10, -92)], OPTS)).toBe(false);
    // Stronger, but by less than weakDropDb.
    expect(isWeakTrailingOwnFix(f(15, -92), [f(10, -83)], OPTS)).toBe(false);
  });

  it('a fix with no signal reading that is not moving is never weak trailing', () => {
    const earlier = [f(0, -60), f(5, -62), f(10, -58)];
    for (const rssi of [undefined, null, '-95', Number.NaN, 0, 3]) {
      expect(isWeakTrailingOwnFix(f(15, rssi), earlier, OPTS)).toBe(false);
    }
    expect(isWeakTrailingOwnFix({ fix_at: f(15).fix_at, reporter_class: 'own', details: null }, earlier, OPTS)).toBe(
      false
    );
  });

  it('only own fixes are weak trailing', () => {
    const earlier = [f(0, -60), f(5, -62), f(10, -58)];
    expect(isWeakTrailingOwnFix(f(15, -95, 'other'), earlier, OPTS)).toBe(false);
    expect(isWeakTrailingOwnFix(f(15, -95, 'unknown'), earlier, OPTS)).toBe(false);
  });

  it('compares only the three newest earlier own fixes that carry an rssi', () => {
    // The strong fix is fourth back among fixes with an rssi: out of reach.
    const earlier = [f(0, -60), f(4, -90), f(6, -91), f(8, -92)];
    expect(isWeakTrailingOwnFix(f(10, -94), earlier, OPTS)).toBe(false);
    // Fixes without an rssi do not use up the three.
    const withGaps = [f(0, -60), f(4, -90), f(5), f(6, null), f(7, -91)];
    expect(isWeakTrailingOwnFix(f(10, -94), withGaps, OPTS)).toBe(true);
  });

  it('honors overridden thresholds', () => {
    const earlier = [f(0, -70)];
    // -85 is above the default -88, so not weak; with weakRssi -80 it is.
    expect(isWeakTrailingOwnFix(f(10, -85), earlier, OPTS)).toBe(false);
    expect(isWeakTrailingOwnFix(f(10, -85), earlier, { ...OPTS, weakRssi: -80 })).toBe(true);
    // A drop of 20 dB: weak trailing by default, not when 25 are needed.
    expect(isWeakTrailingOwnFix(f(10, -90), earlier, OPTS)).toBe(true);
    expect(isWeakTrailingOwnFix(f(10, -90), earlier, { ...OPTS, weakDropDb: 25 })).toBe(false);
    // Ten minutes back: in a 30-minute window, not in a 5-minute one.
    expect(isWeakTrailingOwnFix(f(10, -90), earlier, { ...OPTS, weakWindowMinutes: 5 })).toBe(false);
    expect(isWeakTrailingOwnFix(f(130, -90), [f(0, -70)], { ...OPTS, weakWindowMinutes: 180 })).toBe(true);
  });
});

describe('a moving own fix with no usable signal', () => {
  it('reproduces the walk-away fix: rssi 0 at a walking speed, after a still one, is weak trailing', () => {
    const still = f(0, 0, 'own', 0); // taken beside the tracker: no reading, not moving
    const walking = f(2, 0, 'own', 2.78); // two minutes later, walking away
    expect(isWeakTrailingOwnFix(still, [], OPTS)).toBe(false);
    expect(isWeakTrailingOwnFix(walking, [still], OPTS)).toBe(true);
    // With no earlier fix at all it is still left out: motion alone says it.
    expect(isWeakTrailingOwnFix(walking, [], OPTS)).toBe(true);
  });

  it('no reading at all (missing, null, 0, positive) while moving is weak trailing', () => {
    for (const rssi of [undefined, null, 0, 4, '-70']) {
      expect(isWeakTrailingOwnFix(f(10, rssi, 'own', 1.5), [], OPTS)).toBe(true);
    }
  });

  it('a weak reading while moving is weak trailing, with or without a stronger earlier fix', () => {
    expect(isWeakTrailingOwnFix(f(10, -90, 'own', 3.2), [], OPTS)).toBe(true);
    expect(isWeakTrailingOwnFix(f(10, -88, 'own', 1), [f(0, -91)], OPTS)).toBe(true);
  });

  it('a strong reading while moving is kept: the owner is carrying it', () => {
    expect(isWeakTrailingOwnFix(f(10, -60, 'own', 15), [], OPTS)).toBe(false);
    expect(isWeakTrailingOwnFix(f(10, -87, 'own', 3), [], OPTS)).toBe(false);
  });

  it('below movingSpeed, or an unknown speed, is not moving', () => {
    for (const speed of [0, 0.99, -1, '2', null, Number.NaN]) {
      expect(isWeakTrailingOwnFix(f(10, 0, 'own', speed), [], OPTS)).toBe(false);
    }
    expect(isWeakTrailingOwnFix(f(10, 0, 'own', 2), [], { ...OPTS, movingSpeed: 2.5 })).toBe(false);
    expect(isWeakTrailingOwnFix(f(10, 0, 'own', 2.5), [], { ...OPTS, movingSpeed: 2.5 })).toBe(true);
  });

  it('only own fixes', () => {
    expect(isWeakTrailingOwnFix(f(10, 0, 'other', 3), [], OPTS)).toBe(false);
    expect(isWeakTrailingOwnFix(f(10, undefined, 'unknown', 3), [], OPTS)).toBe(false);
  });

  it('an earlier fix with rssi 0 is no reading, so it is not a stronger fix to drop from', () => {
    // Before, 0 read as a very strong signal and made any later weak fix trailing.
    expect(isWeakTrailingOwnFix(f(10, -92), [f(5, 0)], OPTS)).toBe(false);
    expect(isWeakTrailingOwnFix(f(10, -92), [f(0, -70), f(5, 0)], OPTS)).toBe(true);
  });

  it('advertisedRssi and isMoving read the details', () => {
    expect(advertisedRssi({ details: { advertised_rssi: -71 } })).toBe(-71);
    expect(advertisedRssi({ details: { advertised_rssi: 0 } })).toBeNull();
    expect(advertisedRssi({ details: { advertised_rssi: 2 } })).toBeNull();
    expect(advertisedRssi({ details: null })).toBeNull();
    expect(isMoving({ details: { speed: 1 } }, 1)).toBe(true);
    expect(isMoving({ details: { speed: -1 } }, 1)).toBe(false);
    expect(isMoving({ details: {} }, 1)).toBe(false);
  });
});

describe('weakTrailingOwnFixIds', () => {
  it('judges each own fix against the own fixes before it in the list', () => {
    const fixes = [
      { id: 'a', ...f(0, -60) },
      { id: 'b', ...f(5, -61) },
      { id: 'c', ...f(10, -93) }, // weak trailing
      { id: 'd', ...f(12, -95, 'other') }, // not own
      { id: 'e', ...f(14, -92) }, // still within reach of b
    ];
    expect([...weakTrailingOwnFixIds(fixes, OPTS)].sort()).toEqual(['c', 'e']);
  });
});
