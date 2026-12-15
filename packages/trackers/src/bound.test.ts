import { describe, expect, it } from 'bun:test';
import { BOUND_FLOOR_METERS, RANGE_METERS_PER_DB, fixBoundMeters, signalRangeMeters, type BoundFix } from './bound.js';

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
