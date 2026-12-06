/**
 * Pure rule arithmetic: distance, the zone test with accuracy, staleness, and
 * which rules entry watches a tracker. No I/O, no clock of its own.
 */

import type { Rules, TrackerRow, TrackerRuleEntry, Zone } from './types.js';

const EARTH_RADIUS_METERS = 6_371_008.8;
const HOUR_MS = 60 * 60 * 1000;

export interface Point {
  latitude: number;
  longitude: number;
}

/** Great-circle distance in meters. */
export function haversineMeters(a: Point, b: Point): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Where a fix sits relative to a zone.
 *
 *   outside   — distance > radius + accuracy: clearly out, even at the fix's
 *               most generous reading. Opens `left-zone`.
 *   inside    — distance <= radius: the fix itself lands in the zone. Closes it.
 *   uncertain — in between: an imprecise fix near the edge. Changes nothing.
 *
 * A fix with no accuracy uses `defaultAccuracyMeters`.
 */
export type ZoneVerdict = 'outside' | 'inside' | 'uncertain';

export function zoneVerdict(
  fix: Point & { accuracyMeters: number | null },
  zone: Zone,
  defaultAccuracyMeters: number
): ZoneVerdict {
  const distance = haversineMeters(fix, zone);
  const accuracy = fix.accuracyMeters ?? defaultAccuracyMeters;
  if (distance > zone.radiusMeters + accuracy) return 'outside';
  if (distance <= zone.radiusMeters) return 'inside';
  return 'uncertain';
}

/**
 * Age of the newest fix. A tracker with no fix at all is aged from the time
 * the module first saw it.
 */
export function fixAgeMs(tracker: Pick<TrackerRow, 'last_fix_at' | 'first_seen_at'>, now: Date): number {
  const since = tracker.last_fix_at ?? tracker.first_seen_at;
  return Math.max(0, now.getTime() - since.getTime());
}

export function isStale(
  tracker: Pick<TrackerRow, 'last_fix_at' | 'first_seen_at'>,
  staleHours: number,
  now: Date
): boolean {
  return fixAgeMs(tracker, now) >= staleHours * HOUR_MS;
}

/**
 * The rules entry that watches a tracker, or null when it is unlisted. Match
 * by the vendor's id (exact) or name (case-insensitive, trimmed); the first
 * matching entry wins.
 */
export function matchRule(
  tracker: Pick<TrackerRow, 'name' | 'provider_tracker_id'>,
  rules: Rules
): TrackerRuleEntry | null {
  const name = tracker.name.trim().toLowerCase();
  for (const entry of rules.trackers) {
    if (entry.match.id !== undefined && entry.match.id === tracker.provider_tracker_id) return entry;
    if (entry.match.name !== undefined && entry.match.name.trim().toLowerCase() === name) return entry;
  }
  return null;
}

/** "45m", "26h", "3d 2h". */
export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  return rem === 0 ? `${days}d` : `${days}d ${rem}h`;
}

/** "2026-01-01 14:05 UTC". */
export function formatUtc(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** A plain map link to a point. */
export function mapUrl(point: Point): string {
  const lat = point.latitude.toFixed(6);
  const lon = point.longitude.toFixed(6);
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
}
