/**
 * Is a tracker moving, and how fast (specs/modules/trackers.md, "Moving, and
 * its trail").
 *
 * A fix's position is the reporting phone's, so a parked thing scatters fixes
 * around itself. Two fixes are **apart** when their bound circles do not touch
 * (no one spot fits both), within 15 minutes of each other, at a plausible
 * speed. A tracker is moving when its newest fix is fresh and it and one more
 * fix are both apart from an earlier fix: one stray report is not enough.
 * Pure: no I/O, no clock of its own.
 */

import { fixBoundMeters } from './bound.js';
import { haversineMeters, type Point } from './rules.js';
import type { FixRow, ReporterClass } from './types.js';
import { weakTrailingOwnFixIds, type WeakFixSettings } from './weak-fix.js';

/** The trail and the moving test look this far back. */
export const MOTION_WINDOW_MINUTES = 60;
/** Fixes compared for apartness, and the speed window, span at most this. */
export const APART_WINDOW_MINUTES = 15;
/** The newest fix must be at most this old for the tracker to be moving. */
export const FRESH_MINUTES = 15;
/** A pair implying more than this (m/s, about 157 mph) is a stale position, not travel. */
export const MAX_PLAUSIBLE_SPEED_MPS = 70;
/** At most this many of a tracker's newest fixes in the window are read. */
export const MOTION_FIX_CAP = 300;

const MINUTE_MS = 60_000;

export type MotionFix = Pick<
  FixRow,
  'id' | 'fix_at' | 'latitude' | 'longitude' | 'accuracy_meters' | 'source' | 'details'
> & { reporter_class: ReporterClass };

export interface MotionSettings {
  /** The tracker's `ceilingMeters`: the most any fix's bound may be. */
  ceilingMeters: number;
  weak: WeakFixSettings;
}

export type SpeedSource = 'own-phone' | 'fixes';

export interface TrailPoint {
  id: string;
  fix_at: Date;
  latitude: number;
  longitude: number;
  reporter_class: ReporterClass;
}

export interface Motion {
  moving: boolean;
  speed_mps: number | null;
  speed_source: SpeedSource | null;
  heading_degrees: number | null;
  /** The newest fix considered; null when every fix in the window was dropped. */
  newest_fix_at: Date | null;
  /** Oldest first; empty unless moving. */
  trail: TrailPoint[];
}

/** Initial great-circle bearing from `a` to `b`, degrees clockwise from north, in [0, 360). */
export function initialBearingDegrees(a: Point, b: Point): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const f1 = toRad(a.latitude);
  const f2 = toRad(b.latitude);
  const dl = toRad(b.longitude - a.longitude);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return (deg + 360) % 360;
}

/**
 * True when `f` (the newer) is apart from `e`: at most 15 minutes newer, the
 * two bound circles do not touch, and the implied speed is plausible.
 */
export function isApart(e: MotionFix, f: MotionFix, ceilingMeters: number): boolean {
  const dtMs = f.fix_at.getTime() - e.fix_at.getTime();
  if (dtMs <= 0 || dtMs > APART_WINDOW_MINUTES * MINUTE_MS) return false;
  const d = haversineMeters(e, f);
  if (d <= fixBoundMeters(e, ceilingMeters) + fixBoundMeters(f, ceilingMeters)) return false;
  return d / (dtMs / 1000) <= MAX_PLAUSIBLE_SPEED_MPS;
}

const STILL: Omit<Motion, 'newest_fix_at'> = {
  moving: false,
  speed_mps: null,
  speed_source: null,
  heading_degrees: null,
  trail: [],
};

/**
 * Whether the tracker is moving as of `now`, from its fixes (any order). Fixes
 * outside the last hour, and weak trailing own fixes, are not considered.
 */
export function trackerMotion(fixes: readonly MotionFix[], now: Date, opts: MotionSettings): Motion {
  const from = now.getTime() - MOTION_WINDOW_MINUTES * MINUTE_MS;
  const inWindow = fixes
    .filter((f) => f.fix_at.getTime() >= from && f.fix_at.getTime() <= now.getTime())
    .sort((a, b) => a.fix_at.getTime() - b.fix_at.getTime());
  const weak = opts.weak.ignoreWeakOwnFixes ? weakTrailingOwnFixIds(inWindow, opts.weak) : new Set<string>();
  const considered = inWindow.filter((f) => !weak.has(f.id));
  const n = considered[considered.length - 1];
  if (!n) return { ...STILL, newest_fix_at: null };
  const still = { ...STILL, newest_fix_at: n.fix_at };
  if (now.getTime() - n.fix_at.getTime() > FRESH_MINUTES * MINUTE_MS) return still;

  const last = considered.length - 1;
  let moving = false;
  for (let i = 0; i < last && !moving; i++) {
    const e = considered[i]!;
    if (!isApart(e, n, opts.ceilingMeters)) continue;
    for (let j = i + 1; j < last; j++) {
      if (isApart(e, considered[j]!, opts.ceilingMeters)) {
        moving = true;
        break;
      }
    }
  }
  if (!moving) return still;

  const windowStart = n.fix_at.getTime() - APART_WINDOW_MINUTES * MINUTE_MS;
  const speedWindow = considered.filter((f) => f.fix_at.getTime() >= windowStart);
  const s = speedWindow[0]!;
  const ownSpeeds = speedWindow
    .filter((f) => f.reporter_class === 'own' && f.source === 'poll')
    .map((f) => f.details?.speed)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  let speed: number;
  let source: SpeedSource;
  if (ownSpeeds.length > 0) {
    speed = ownSpeeds.reduce((a, b) => a + b, 0) / ownSpeeds.length;
    source = 'own-phone';
  } else {
    const dt = (n.fix_at.getTime() - s.fix_at.getTime()) / 1000;
    speed = dt > 0 ? haversineMeters(s, n) / dt : 0;
    source = 'fixes';
  }

  return {
    moving: true,
    speed_mps: speed,
    speed_source: source,
    heading_degrees: initialBearingDegrees(s, n),
    newest_fix_at: n.fix_at,
    trail: considered.map((f) => ({
      id: f.id,
      fix_at: f.fix_at,
      latitude: f.latitude,
      longitude: f.longitude,
      reporter_class: f.reporter_class,
    })),
  };
}
