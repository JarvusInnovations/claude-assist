/**
 * Pure view logic for the Trackers screen (specs/modules/trackers.md, "The map
 * screen"): list order, the time windows, and how each fix is drawn. No DOM,
 * no map library, so it is testable with `bun test`.
 */

import type { ReporterClass, TrackerEstimate, TrackerFix, TrackerSummary } from "@/types/api";

export const TIME_WINDOWS = ["episode", "24h", "7d", "30d", "all"] as const;
export type TimeWindow = (typeof TIME_WINDOWS)[number];

export const WINDOW_LABEL: Record<TimeWindow, string> = {
  episode: "This episode",
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
  all: "All",
};

const HOUR_MS = 3_600_000;
const WINDOW_MS: Record<Exclude<TimeWindow, "episode" | "all">, number> = {
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
};

export function parseWindow(value: string | null): TimeWindow {
  return (TIME_WINDOWS as readonly string[]).includes(value ?? "") ? (value as TimeWindow) : "episode";
}

/**
 * The `since` the estimate is asked with: none for "this episode" and "all"
 * (the walk back finds the episode itself), now minus the span otherwise.
 */
export function estimateSince(window: TimeWindow, now: Date): string | undefined {
  if (window === "episode" || window === "all") return undefined;
  return new Date(now.getTime() - WINDOW_MS[window]).toISOString();
}

/**
 * The `since` the fixes are fetched with. "This episode" starts at the
 * estimate's episode start; null means wait for the estimate first.
 */
export function fixesSince(window: TimeWindow, now: Date, estimate: TrackerEstimate | undefined): string | undefined | null {
  if (window === "episode") {
    if (!estimate) return null;
    return estimate.episode_start ?? undefined;
  }
  return estimateSince(window, now);
}

/** Watched first, then the rest (folded away by the screen); each by name. */
export function splitTrackers(trackers: TrackerSummary[]): { watched: TrackerSummary[]; rest: TrackerSummary[] } {
  const byName = (a: TrackerSummary, b: TrackerSummary) => a.name.localeCompare(b.name);
  return {
    watched: trackers.filter((t) => t.watched).sort(byName),
    rest: trackers.filter((t) => !t.watched).sort(byName),
  };
}

/** "45m", "26h", "3d". */
export function formatAgeSeconds(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export const REPORTER_LABEL: Record<ReporterClass, string> = {
  own: "own phone",
  other: "another phone",
  unknown: "no reporter",
};

/** Own and other in two colors; a fix with no reporter in a neutral third. */
export const REPORTER_COLOR: Record<ReporterClass, string> = {
  own: "#059669",
  other: "#ea580c",
  unknown: "#64748b",
};

export const ESTIMATE_COLOR = "#2563eb";

/** How the estimate treated a fix: used for the point, skipped as a stray, or cut by the walk. */
export type FixRole = "used" | "skipped" | "cut";

export interface FixStyle {
  color: string;
  role: FixRole;
  /** 1 for the newest fix in view, down to MIN_OPACITY for the oldest. */
  opacity: number;
  /** Used fixes are drawn solid; skipped and cut ones hollow. */
  filled: boolean;
  dashed: boolean;
}

const MIN_OPACITY = 0.25;

export function fixRole(fix: TrackerFix, estimate: TrackerEstimate | undefined): FixRole {
  if (!estimate) return "cut";
  if (estimate.used_fix_ids.includes(fix.id)) return "used";
  if (estimate.skipped_fix_ids.includes(fix.id)) return "skipped";
  return "cut";
}

/** Style every fix in view: color by reporter, solid when used, fainter when older. */
export function styleFixes(fixes: TrackerFix[], estimate: TrackerEstimate | undefined): Map<string, FixStyle> {
  const times = fixes.map((f) => new Date(f.fix_at).getTime());
  const newest = Math.max(...times);
  const oldest = Math.min(...times);
  const span = newest - oldest;
  const styles = new Map<string, FixStyle>();
  fixes.forEach((fix, i) => {
    const role = fixRole(fix, estimate);
    const recency = span > 0 ? (times[i]! - oldest) / span : 1;
    const fade = MIN_OPACITY + (1 - MIN_OPACITY) * recency;
    styles.set(fix.id, {
      color: REPORTER_COLOR[fix.reporter_class],
      role,
      opacity: role === "cut" ? Math.min(fade, 0.5) : fade,
      filled: role === "used",
      dashed: role === "cut",
    });
  });
  return styles;
}

export const ROLE_LABEL: Record<FixRole, string> = {
  used: "used in the estimate",
  skipped: "skipped as a stray",
  cut: "outside the episode",
};

/** Hover / tap text for a fix: its time, accuracy and class, and whether it came from vendor history. */
export function fixLabel(fix: TrackerFix, role: FixRole): string {
  const accuracy = fix.accuracy_meters == null ? "accuracy unknown" : `±${Math.round(fix.accuracy_meters)} m`;
  const parts = [new Date(fix.fix_at).toLocaleString(), accuracy, REPORTER_LABEL[fix.reporter_class]];
  if (fix.source === "history") parts.push("from vendor history");
  parts.push(ROLE_LABEL[role]);
  return parts.join(" · ");
}

export const BASIS_LABEL: Record<TrackerEstimate["basis"], string> = {
  median: "center of the cluster",
  own: "own phone was beside it",
  newest: "newest fix (too few to cluster)",
  none: "no fixes",
};
