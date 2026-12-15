/**
 * Pure view logic for a moving tracker's trail (specs/modules/trackers.md,
 * "The map screen" and "Moving, and its trail"): how each segment fades with
 * its own age, which way it points, how wide it is, and the speed pill's
 * text. No DOM, no map library, so it is testable with `bun test`.
 */

import type { TrackerMotion } from "@/types/api";

/** A trail shows the last hour; a segment is gone when its older fix is an hour old. */
export const TRAIL_WINDOW_MS = 60 * 60_000;
/** How often the open page redraws the trail so it keeps fading between fetches. */
export const TRAIL_TICK_MS = 15_000;
/** The trail's color. Direction never rests on it: chevrons, width and the arrow carry it. */
export const TRAIL_COLOR = "#7c3aed";

const MPS_TO_MPH = 3600 / 1609.344;
const MIN_WEIGHT = 2;
const MAX_WEIGHT = 6;

export interface TrailPointView {
  latitude: number;
  longitude: number;
  /** Epoch milliseconds. */
  at: number;
}

export interface TrailSegment {
  from: TrailPointView;
  to: TrailPointView;
  /** 1 - age / 1 h, clamped, where age is that of the segment's older fix. */
  opacity: number;
  /** Line width in pixels: wider toward the newest. */
  weight: number;
  /** Direction of travel along the segment, degrees clockwise from north. */
  bearing: number;
}

/** A segment's opacity at `ageMs` old: 1 now, falling linearly to 0 at one hour, never outside 0 to 1. */
export function segmentOpacity(ageMs: number): number {
  return Math.min(1, Math.max(0, 1 - ageMs / TRAIL_WINDOW_MS));
}

/** Initial bearing from `a` to `b`, degrees clockwise from north, in [0, 360). */
export function bearingDegrees(a: Pick<TrailPointView, "latitude" | "longitude">, b: Pick<TrailPointView, "latitude" | "longitude">): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const f1 = toRad(a.latitude);
  const f2 = toRad(b.latitude);
  const dl = toRad(b.longitude - a.longitude);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * The segments of a trail as of `nowMs`: one per pair of consecutive points
 * in time order, each with its own opacity from its own older fix. A segment
 * whose older fix is an hour old or more is left out, and so is any point
 * that old.
 */
export function trailSegments(points: readonly TrailPointView[], nowMs: number): TrailSegment[] {
  const sorted = [...points].sort((a, b) => a.at - b.at);
  const segments: TrailSegment[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const from = sorted[i - 1]!;
    const to = sorted[i]!;
    const opacity = segmentOpacity(nowMs - from.at);
    if (opacity <= 0) continue;
    segments.push({
      from,
      to,
      opacity,
      weight: MIN_WEIGHT + (MAX_WEIGHT - MIN_WEIGHT) * opacity,
      bearing: bearingDegrees(from, to),
    });
  }
  return segments;
}

/** "23 mph", rounded to a whole number. */
export function formatSpeedMph(mps: number): string {
  return `${Math.round(mps * MPS_TO_MPH)} mph`;
}

/** What the map draws for one moving tracker. */
export interface MapTrail {
  id: string;
  points: TrailPointView[];
  headingDegrees: number;
  /** The pill's text, e.g. "23 mph". */
  speedLabel: string;
  /** Tooltip on the arrow: the name, speed and where the speed came from. */
  label: string;
  color: string;
}

const SPEED_SOURCE_LABEL = {
  "own-phone": "from your phone travelling with it",
  fixes: "from distance over time between its fixes",
} as const;

/**
 * The trails to draw: one per moving tracker among `motion` (only those in
 * `ids` when given). A tracker that is not moving, or has no speed or
 * heading, draws nothing.
 */
export function toMapTrails(motion: readonly TrackerMotion[], ids?: ReadonlySet<string>): MapTrail[] {
  const out: MapTrail[] = [];
  for (const m of motion) {
    if (ids && !ids.has(m.tracker_id)) continue;
    if (!m.moving || m.speed_mps == null || m.heading_degrees == null || m.trail.length === 0) continue;
    const speedLabel = formatSpeedMph(m.speed_mps);
    out.push({
      id: m.tracker_id,
      points: m.trail.map((p) => ({ latitude: p.latitude, longitude: p.longitude, at: new Date(p.fix_at).getTime() })),
      headingDegrees: m.heading_degrees,
      speedLabel,
      label: `${m.name}: moving, ${speedLabel} ${m.speed_source ? SPEED_SOURCE_LABEL[m.speed_source] : ""}`.trim(),
      color: TRAIL_COLOR,
    });
  }
  return out;
}

/** The trail's newest point, where the arrow and pill sit; null when every point is over an hour old. */
export function trailHead(trail: MapTrail, nowMs: number): TrailPointView | null {
  const live = trail.points.filter((p) => nowMs - p.at < TRAIL_WINDOW_MS);
  if (live.length === 0) return null;
  return live.reduce((a, b) => (b.at > a.at ? b : a));
}
