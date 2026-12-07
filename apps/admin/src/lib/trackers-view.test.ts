import { describe, expect, it } from 'bun:test';
import {
  estimateSince,
  fixesSince,
  fixLabel,
  formatAgeSeconds,
  parseWindow,
  splitTrackers,
  styleFixes,
} from './trackers-view';
import type { TrackerEstimate, TrackerFix, TrackerSummary } from '@/types/api';

const NOW = new Date('2026-01-10T00:00:00Z');

function tracker(name: string, watched: boolean): TrackerSummary {
  return {
    id: `fake-${name}`,
    provider: 'tile',
    name,
    kind: 'TILE',
    is_reporter: false,
    watched,
    missing_since: null,
    last_fix: null,
    open_conditions: [],
  };
}

function fix(
  id: string,
  iso: string,
  cls: TrackerFix['reporter_class'] = 'other',
  source: TrackerFix['source'] = 'poll'
): TrackerFix {
  return { id, fix_at: iso, latitude: 0, longitude: 0, accuracy_meters: 20, reported_by: null, reporter_class: cls, source };
}

const estimate = (over: Partial<TrackerEstimate> = {}): TrackerEstimate => ({
  tracker_id: 'fake',
  name: 'EXAMPLE bag',
  basis: 'median',
  latitude: 0,
  longitude: 0,
  half_radius_meters: 30,
  episode_start: '2026-01-09T00:00:00.000Z',
  newest_fix_at: '2026-01-09T12:00:00.000Z',
  used: 2,
  skipped: 1,
  used_fix_ids: ['a', 'b'],
  skipped_fix_ids: ['c'],
  ...over,
});

describe('trackers view', () => {
  it('puts watched trackers first, the rest apart, each by name', () => {
    const { watched, rest } = splitTrackers([
      tracker('EXAMPLE zebra', true),
      tracker('EXAMPLE apple', false),
      tracker('EXAMPLE bike', true),
    ]);
    expect(watched.map((t) => t.name)).toEqual(['EXAMPLE bike', 'EXAMPLE zebra']);
    expect(rest.map((t) => t.name)).toEqual(['EXAMPLE apple']);
  });

  it('maps the time control to since values', () => {
    expect(parseWindow('7d')).toBe('7d');
    expect(parseWindow('bogus')).toBe('episode');
    expect(parseWindow(null)).toBe('episode');
    expect(estimateSince('episode', NOW)).toBeUndefined();
    expect(estimateSince('all', NOW)).toBeUndefined();
    expect(estimateSince('24h', NOW)).toBe('2026-01-09T00:00:00.000Z');
    expect(estimateSince('30d', NOW)).toBe('2025-12-11T00:00:00.000Z');
    // "This episode" waits for the estimate, then starts at its episode start.
    expect(fixesSince('episode', NOW, undefined)).toBeNull();
    expect(fixesSince('episode', NOW, estimate())).toBe('2026-01-09T00:00:00.000Z');
    expect(fixesSince('7d', NOW, estimate())).toBe('2026-01-03T00:00:00.000Z');
  });

  it('draws used fixes solid, skipped hollow, cut hollow and dashed; own and other in two colors; older fainter', () => {
    const fixes = [
      fix('a', '2026-01-09T12:00:00Z', 'own'),
      fix('b', '2026-01-09T06:00:00Z'),
      fix('c', '2026-01-09T03:00:00Z'),
      fix('d', '2026-01-09T00:00:00Z'),
    ];
    const s = styleFixes(fixes, estimate());
    expect(s.get('a')).toMatchObject({ role: 'used', filled: true, dashed: false, opacity: 1 });
    expect(s.get('b')).toMatchObject({ role: 'used', filled: true });
    expect(s.get('c')).toMatchObject({ role: 'skipped', filled: false, dashed: false });
    expect(s.get('d')).toMatchObject({ role: 'cut', filled: false, dashed: true, opacity: 0.25 });
    expect(s.get('a')!.color).not.toBe(s.get('b')!.color);
    expect(s.get('b')!.opacity).toBeLessThan(s.get('a')!.opacity);
    expect(s.get('c')!.opacity).toBeLessThan(s.get('b')!.opacity);
  });

  it('labels a fix with its time, accuracy and class', () => {
    const label = fixLabel(fix('a', '2026-01-09T12:00:00Z', 'own'), 'used');
    expect(label).toContain('±20 m');
    expect(label).toContain('own phone');
    expect(label).toContain('used in the estimate');
    expect(label).not.toContain('history');
  });

  it('says when a fix came from vendor history', () => {
    const label = fixLabel(fix('h', '2026-01-09T12:00:00Z', 'unknown', 'history'), 'used');
    expect(label).toContain('no reporter · from vendor history · used in the estimate');
  });

  it('formats ages', () => {
    expect(formatAgeSeconds(59)).toBe('0m');
    expect(formatAgeSeconds(3 * 3600)).toBe('3h');
    expect(formatAgeSeconds(5 * 86400)).toBe('5d');
  });
});
