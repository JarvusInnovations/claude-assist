import { describe, expect, it } from 'bun:test';
import {
  ANCHOR_RADIUS_FLOOR_METERS,
  BOUND_FLOOR_METERS,
  OWN_FIX_RADIUS_METERS,
  RANGE_METERS_PER_DB,
  UNKNOWN_SPEED_MPS,
  anchorRadiusMeters,
  MOVE_ERROR_SHARE,
  fixBoundMeters,
  fixReach,
  lagMeters,
  lagSeconds,
  signalBoundMeters,
  signalRangeMeters,
  type BoundFix,
} from './bound.js';
import { haversineMeters } from './rules.js';
import { north } from './test-helpers.js';

const fix = (rssi: unknown, accuracy: number | null): BoundFix => ({
  accuracy_meters: accuracy,
  details: rssi === undefined ? {} : { advertised_rssi: rssi },
});

describe('signalRangeMeters', () => {
  it('is 20 m at -60 dBm and stronger', () => {
    expect(signalRangeMeters(-60)).toBe(20);
    expect(signalRangeMeters(-45)).toBe(20);
    expect(signalRangeMeters(-1)).toBe(20);
  });

  it('is 185 m at -100 dBm and weaker', () => {
    expect(signalRangeMeters(-100)).toBe(185);
    expect(signalRangeMeters(-110)).toBe(185);
  });

  it('rises 4.125 m per dB in between', () => {
    expect(RANGE_METERS_PER_DB).toBe(4.125);
    expect(signalRangeMeters(-61)).toBeCloseTo(24.125, 9);
    expect(signalRangeMeters(-80)).toBeCloseTo(102.5, 9);
    expect(signalRangeMeters(-94)).toBeCloseTo(160.25, 9);
    expect(signalRangeMeters(-99)).toBeCloseTo(180.875, 9);
  });
});

describe('fixBoundMeters', () => {
  it('is the signal range plus the accuracy, under the ceiling', () => {
    expect(fixBoundMeters(fix(-80, 10), 200)).toBeCloseTo(112.5, 9);
    expect(fixBoundMeters(fix(-94, 10), 200)).toBeCloseTo(170.25, 9);
  });

  it('never goes below the 30 m floor', () => {
    expect(BOUND_FLOOR_METERS).toBe(30);
    expect(fixBoundMeters(fix(-50, 3), 75)).toBe(30);
    expect(fixBoundMeters(fix(-60, 0), 200)).toBe(30);
    expect(fixBoundMeters(fix(-62, 2), 75)).toBeCloseTo(30.25, 9); // 28.25 + 2, just above
  });

  it('never goes above the ceiling', () => {
    expect(fixBoundMeters(fix(-100, 10), 75)).toBe(75);
    expect(fixBoundMeters(fix(-100, 10), 200)).toBe(195);
    expect(fixBoundMeters(fix(-102, 30), 200)).toBe(200);
  });

  it('a ceiling under the floor is the bound for every fix', () => {
    expect(fixBoundMeters(fix(-50, 1), 20)).toBe(20);
    expect(fixBoundMeters(fix(-100, 50), 20)).toBe(20);
  });

  it('no signal reading is the ceiling: missing, 0, positive or not a number', () => {
    for (const rssi of [undefined, null, 0, 5, '-80', Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(fixBoundMeters(fix(rssi, 5), 75)).toBe(75);
      expect(fixBoundMeters(fix(rssi, 5), 200)).toBe(200);
    }
    expect(fixBoundMeters({ accuracy_meters: 5, details: null }, 75)).toBe(75);
    expect(fixBoundMeters({ accuracy_meters: 5 }, 75)).toBe(75);
  });

  it('no accuracy is the ceiling', () => {
    expect(fixBoundMeters(fix(-60, null), 75)).toBe(75);
    expect(fixBoundMeters(fix(-60, Number.NaN), 75)).toBe(75);
  });
});

describe('lagMeters', () => {
  const T = new Date('2026-01-01T00:00:30Z');
  const lagged = (seconds: number, speed?: unknown): BoundFix => ({
    accuracy_meters: 8,
    fix_at: T,
    details: { advertised_rssi: -65, discovery_timestamp: T.getTime() - seconds * 1000, ...(speed === undefined ? {} : { speed }) },
  });

  it('is the seconds between hearing and the fix, times the phone speed, either way round', () => {
    expect(lagMeters(lagged(10, 2))).toBe(20);
    expect(lagMeters(lagged(-10, 2))).toBe(20);
    expect(lagMeters(lagged(10, 0))).toBe(0);
  });

  it('uses 3 m/s when the phone gave no speed', () => {
    expect(UNKNOWN_SPEED_MPS).toBe(3);
    for (const speed of [undefined, -1, '4', null, Number.NaN]) expect(lagMeters(lagged(18, speed))).toBe(54);
  });

  it('is 0 with no discovery time or no fix time', () => {
    expect(lagMeters({ accuracy_meters: 8, fix_at: T, details: { speed: 5 } })).toBe(0);
    expect(lagMeters({ accuracy_meters: 8, fix_at: T, details: { discovery_timestamp: 0, speed: 5 } })).toBe(0);
    expect(lagMeters({ accuracy_meters: 8, details: { discovery_timestamp: T.getTime() - 9000, speed: 5 } })).toBe(0);
  });

  it('adds to the bound after the ceiling: a strong report 18 s after hearing with no speed', () => {
    // range 40.625 + accuracy 8, then lag 54
    expect(fixBoundMeters(lagged(18), 200)).toBeCloseTo(102.625, 9);
    // The ceiling caps only the signal part: 40 + 54.
    expect(fixBoundMeters(lagged(18), 40)).toBe(94);
    expect(fixBoundMeters(lagged(0), 200)).toBeCloseTo(48.625, 9);
  });
});

describe('anchorRadiusMeters', () => {
  const at = (meters: number) => ({ latitude: north(meters), longitude: 0 });
  const origin = at(0);

  it('one own fix is worth 30 m', () => {
    expect(OWN_FIX_RADIUS_METERS).toBe(30);
    expect(anchorRadiusMeters(origin, [origin], haversineMeters)).toBe(30);
  });

  it('consistent fixes shrink it as 30 / sqrt(n), never under the 15 m floor', () => {
    expect(ANCHOR_RADIUS_FLOOR_METERS).toBe(15);
    expect(anchorRadiusMeters(origin, [origin, at(1)], haversineMeters)).toBeCloseTo(30 / Math.SQRT2, 9);
    expect(anchorRadiusMeters(origin, [at(1), at(-1), origin, at(2)], haversineMeters)).toBe(15);
    expect(anchorRadiusMeters(origin, [at(1), at(-1), origin, at(2), at(-2)], haversineMeters)).toBe(15);
  });

  it('fixes that disagree hold it open: the median distance from the point', () => {
    // Two fixes 200 m apart, the point between them.
    expect(anchorRadiusMeters(at(100), [origin, at(200)], haversineMeters)).toBeCloseTo(100, 3);
    // Five, three tight and two far: the median distance is the tight ones'.
    expect(anchorRadiusMeters(origin, [origin, at(2), at(-2), at(300), at(400)], haversineMeters)).toBe(15);
  });

  it('with no fixes, the one-fix radius', () => {
    expect(anchorRadiusMeters(origin, [], haversineMeters)).toBe(30);
  });
});

describe('fixReach: moving a fix for the phone\u2019s motion', () => {
  const T = new Date('2026-01-01T00:00:30Z');
  /** A fix at 0,0 heard `lag` seconds after its position was taken. */
  const moving = (lag: number, details: Record<string, unknown>, accuracy = 4) => ({
    latitude: 0,
    longitude: 0,
    accuracy_meters: accuracy,
    fix_at: T,
    details: { advertised_rssi: -88, discovery_timestamp: T.getTime() + lag * 1000, ...details },
  });
  const origin = { latitude: 0, longitude: 0 };
  const northOf = (p: { latitude: number; longitude: number }) => (p.latitude * 6_371_008.8 * Math.PI) / 180;
  const eastOf = (p: { latitude: number; longitude: number }) => (p.longitude * 6_371_008.8 * Math.PI) / 180;

  it('heard after the position was taken: moves forward along the course by speed x lag', () => {
    const r = fixReach(moving(15, { speed: 7, course: 0, speed_accuracy: 1, course_accuracy: 5 }), 150);
    expect(northOf(r.point)).toBeCloseTo(105, 6);
    expect(eastOf(r.point)).toBeCloseTo(0, 6);
    expect(haversineMeters(r.point, origin)).toBeCloseTo(105, 3);
    expect(r.movedMeters).toBeCloseTo(105, 9);
    const east = fixReach(moving(10, { speed: 3, course: 90, speed_accuracy: 0, course_accuracy: 0 }), 150);
    expect(eastOf(east.point)).toBeCloseTo(30, 6);
    expect(northOf(east.point)).toBeCloseTo(0, 6);
  });

  it('heard before the position was taken: moves back along the course', () => {
    const r = fixReach(moving(-10, { speed: 5, course: 0, speed_accuracy: 0, course_accuracy: 0 }), 150);
    expect(northOf(r.point)).toBeCloseTo(-50, 6);
    expect(lagSeconds(moving(-10, {}))).toBe(-10);
  });

  it('the motion part is the uncertainty of the move, added after the ceiling', () => {
    const r = fixReach(moving(15, { speed: 7, course: 0, speed_accuracy: 1, course_accuracy: 5 }), 150);
    // signal: min(150, 135.5 + 4) = 139.5; motion: hypot(1 x 15, 105 x 5 deg)
    const motion = Math.hypot(15, 105 * ((5 * Math.PI) / 180));
    expect(r.boundMeters).toBeCloseTo(139.5 + motion, 9);
    expect(signalBoundMeters(moving(15, {}), 150)).toBe(139.5);
    // A tighter ceiling cuts the signal part, never the motion part.
    expect(fixReach(moving(15, { speed: 7, course: 0, speed_accuracy: 1, course_accuracy: 5 }), 100).boundMeters).toBeCloseTo(
      100 + motion,
      9
    );
  });

  it('a missing speed or course accuracy is a quarter of the displacement for that term', () => {
    expect(MOVE_ERROR_SHARE).toBe(0.25);
    const r = fixReach(moving(10, { speed: 4, course: 180, speed_accuracy: -1, course_accuracy: -1 }), 200);
    expect(northOf(r.point)).toBeCloseTo(-40, 6);
    const signal = signalBoundMeters(moving(10, {}), 200);
    expect(r.boundMeters).toBeCloseTo(signal + Math.hypot(10, 10), 9);
  });

  it('no course, no speed, or no discovery time: stays put with the whole lag allowance', () => {
    for (const details of [{ speed: 7 }, { speed: 7, course: -1 }, { course: 90 }, { speed: -1, course: 90 }]) {
      const r = fixReach(moving(15, details), 150);
      expect(r.point).toEqual(origin);
      expect(r.movedMeters).toBe(0);
      expect(r.boundMeters).toBeCloseTo(signalBoundMeters(moving(15, details), 150) + lagMeters(moving(15, details)), 9);
    }
    const none = fixReach({ latitude: 0, longitude: 0, accuracy_meters: 4, fix_at: T, details: { advertised_rssi: -88, speed: 7, course: 0 } }, 150);
    expect(none.point).toEqual(origin);
    expect(none.boundMeters).toBe(139.5);
  });

  it('speed 0 with a course does not move it, and adds nothing', () => {
    const r = fixReach(moving(15, { speed: 0, course: 30, speed_accuracy: 0, course_accuracy: 10 }), 200);
    expect(r.point.latitude).toBeCloseTo(0, 12);
    expect(r.boundMeters).toBeCloseTo(signalBoundMeters(moving(15, {}), 200), 9);
  });
});
