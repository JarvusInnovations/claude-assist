import { describe, expect, it } from 'bun:test';
import {
  TRAIL_WINDOW_MS,
  bearingDegrees,
  formatSpeedMph,
  segmentOpacity,
  toMapTrails,
  trailHead,
  trailSegments,
  type TrailPointView,
} from './trackers-trail';
import type { TrackerMotion } from '@/types/api';

// Synthetic coordinates only.
const NOW = Date.parse('2026-03-01T12:00:00Z');
const MIN = 60_000;
const pt = (minutesAgo: number, north: number, east = 0): TrailPointView => ({
  latitude: 10 + north / 111_195,
  longitude: 20 + east / 109_500,
  at: NOW - minutesAgo * MIN,
});

describe('segmentOpacity', () => {
  it('is 1 now, 0.5 at 30 minutes, 0 at an hour and beyond, never above 1', () => {
    expect(segmentOpacity(0)).toBe(1);
    expect(segmentOpacity(30 * MIN)).toBeCloseTo(0.5, 10);
    expect(segmentOpacity(45 * MIN)).toBeCloseTo(0.25, 10);
    expect(segmentOpacity(TRAIL_WINDOW_MS)).toBe(0);
    expect(segmentOpacity(2 * TRAIL_WINDOW_MS)).toBe(0);
    expect(segmentOpacity(-5 * MIN)).toBe(1);
  });

  it('falls continuously: a second older is a little fainter', () => {
    expect(segmentOpacity(10 * MIN + 1000)).toBeLessThan(segmentOpacity(10 * MIN));
    expect(segmentOpacity(10 * MIN) - segmentOpacity(10 * MIN + 1000)).toBeCloseTo(1000 / TRAIL_WINDOW_MS, 12);
  });
});

describe('trailSegments: each segment ages on its own', () => {
  const trail = [pt(50, 0), pt(40, 500), pt(20, 1000), pt(5, 1500), pt(0, 2000)];

  it('gives every segment its own opacity from its older fix, newest the most opaque', () => {
    const segs = trailSegments(trail, NOW);
    expect(segs.map((s) => Number(s.opacity.toFixed(4)))).toEqual([
      Number((1 - 50 / 60).toFixed(4)),
      Number((1 - 40 / 60).toFixed(4)),
      Number((1 - 20 / 60).toFixed(4)),
      Number((1 - 5 / 60).toFixed(4)),
    ]);
    for (let i = 1; i < segs.length; i++) expect(segs[i]!.opacity).toBeGreaterThan(segs[i - 1]!.opacity);
    // Width follows the age too: the trail widens toward its head.
    for (let i = 1; i < segs.length; i++) expect(segs[i]!.weight).toBeGreaterThan(segs[i - 1]!.weight);
  });

  it('keeps fading as the clock moves, with no new data, and drops a segment whose older fix passes an hour', () => {
    const later = trailSegments(trail, NOW + 15 * MIN);
    expect(later).toHaveLength(3); // the 50-minute segment is now 65 minutes old
    expect(later[0]!.opacity).toBeCloseTo(1 - 55 / 60, 10);
    const earlier = trailSegments(trail, NOW);
    expect(later[0]!.opacity).toBeLessThan(earlier[1]!.opacity);
    expect(trailSegments(trail, NOW + 60 * MIN)).toHaveLength(0);
  });

  it('sorts points by time and points each segment the way of travel', () => {
    const segs = trailSegments([pt(0, 0, 1000), pt(10, 0, 0)], NOW);
    expect(segs).toHaveLength(1);
    expect(segs[0]!.bearing).toBeCloseTo(90, 0);
  });
});

describe('bearingDegrees and formatSpeedMph', () => {
  it('reads compass bearings', () => {
    expect(bearingDegrees(pt(0, 0), pt(0, 1000))).toBeCloseTo(0, 0);
    expect(bearingDegrees(pt(0, 0), pt(0, -1000))).toBeCloseTo(180, 0);
    expect(bearingDegrees(pt(0, 0), pt(0, 0, -1000))).toBeCloseTo(270, 0);
  });

  it('shows whole miles per hour', () => {
    expect(formatSpeedMph(0)).toBe('0 mph');
    expect(formatSpeedMph(10)).toBe('22 mph');
    expect(formatSpeedMph(1.4)).toBe('3 mph');
  });
});

describe('toMapTrails and trailHead', () => {
  const motion = (over: Partial<TrackerMotion>): TrackerMotion => ({
    tracker_id: 'fake-1',
    name: 'EXAMPLE car',
    moving: true,
    speed_mps: 13.4,
    speed_source: 'fixes',
    heading_degrees: 45,
    newest_fix_at: new Date(NOW).toISOString(),
    trail: [
      { id: 'a', fix_at: new Date(NOW - 10 * MIN).toISOString(), latitude: 10, longitude: 20, reporter_class: 'other' },
      { id: 'b', fix_at: new Date(NOW).toISOString(), latitude: 10.01, longitude: 20.01, reporter_class: 'own' },
    ],
    ...over,
  });

  it('draws a moving tracker and nothing for a stationary one', () => {
    const trails = toMapTrails([
      motion({}),
      motion({ tracker_id: 'fake-2', moving: false, speed_mps: null, heading_degrees: null, trail: [] }),
    ]);
    expect(trails).toHaveLength(1);
    expect(trails[0]).toMatchObject({ id: 'fake-1', speedLabel: '30 mph', headingDegrees: 45 });
    expect(trails[0]!.points).toHaveLength(2);
    expect(trails[0]!.label).toContain('distance over time');
  });

  it('keeps only the trackers asked for', () => {
    expect(toMapTrails([motion({})], new Set(['fake-9']))).toEqual([]);
  });

  it('puts the head at the newest point under an hour old', () => {
    const [trail] = toMapTrails([motion({})]);
    expect(trailHead(trail!, NOW)!.at).toBe(NOW);
    expect(trailHead(trail!, NOW + 2 * TRAIL_WINDOW_MS)).toBeNull();
  });
});
