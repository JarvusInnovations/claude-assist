/**
 * Trackers types — the provider seam, the stored rows, and the rules.
 *
 * A fix is where some phone was when it heard the tracker, with that phone's
 * accuracy plus Bluetooth range. It is not where the tracker is now, and the
 * absence of a new fix has many causes. Nothing in this vocabulary claims more.
 */

// ── Provider seam ─────────────────────────────────────────────────────────

/** One fix as the vendor reported it. `at` is the vendor's fix time, never the poll time. */
export interface ProviderFix {
  at: Date;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  /** The vendor's id for the device that reported this fix; stored as given, never classified. */
  reportedBy: string | null;
  /**
   * The provider's allowlisted extras. A provider builds this from an explicit
   * list of keys and drops everything else; the vendor payload never crosses
   * this seam.
   */
  details: Record<string, unknown>;
}

export interface ProviderTracker {
  providerTrackerId: string;
  name: string;
  kind: string | null;
  /**
   * True when this is one of the owner's phones, not a tag. A reporting
   * device's own fixes carry its own reporter id, which is how the module
   * learns which reporters are the owner's (specs/modules/trackers.md, "Whose
   * phone reported it"). For Tile: kind `PHONE`.
   */
  isReporter: boolean;
  /** null when the vendor returned no state for it. */
  lastFix: ProviderFix | null;
}

/** A tracker vendor (or, later, a local presence listener) behind one seam. */
export interface TrackerProvider {
  readonly id: string;
  listTrackers(): Promise<ProviderTracker[]>;
  /**
   * Optional: the vendor's own history of one tracker's fixes between `from`
   * and `to`, sorted oldest first with one fix per time. A provider without it
   * is skipped by the history task; one whose account lacks the feature raises
   * `unavailable`. A history fix has no reporter and empty `details`
   * (specs/modules/trackers.md, "Filling gaps from vendor history").
   */
  listHistory?(providerTrackerId: string, from: Date, to: Date): Promise<ProviderFix[]>;
}

/**
 * The three ways a provider fails, which the poller treats differently in its
 * logs. Any of them fails the whole poll: no fixes, no rules, no heartbeat.
 *
 *   unauthenticated — credentials rejected (after one re-login)
 *   unavailable     — network, 5xx, timeout, rate limit
 *   contract        — the response no longer has the expected shape
 */
export type ProviderErrorKind = 'unauthenticated' | 'unavailable' | 'contract';

export class TrackerProviderError extends Error {
  readonly kind: ProviderErrorKind;
  constructor(kind: ProviderErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TrackerProviderError';
    this.kind = kind;
  }
}

// ── Stored rows ───────────────────────────────────────────────────────────

export interface TrackerRow {
  id: string;
  provider: string;
  provider_tracker_id: string;
  name: string;
  kind: string | null;
  /** One of the owner's phones (a reporting device), not a tag. */
  is_reporter: boolean;
  first_seen_at: Date;
  last_polled_at: Date;
  missing_since: Date | null;
  last_fix_id: string | null;
  last_fix_at: Date | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_accuracy_meters: number | null;
  last_reported_by: string | null;
  /** How far the history task has asked for this tracker; null until its first run. */
  history_synced_through: Date | null;
}

/** Where a stored fix came from: the module's own poll, or the vendor's history. */
export type FixSource = 'poll' | 'history';

export interface FixRow {
  id: string;
  tracker_id: string;
  fix_at: Date;
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  reported_by: string | null;
  source: FixSource;
  observed_at: Date;
  details: Record<string, unknown>;
}

/**
 * Whose phone reported a fix, computed when read: `own` when its reporter is
 * one of the owner's learned reporters, `other` when it has a different one,
 * `unknown` when it has none.
 */
export type ReporterClass = 'own' | 'other' | 'unknown';

/** One learned own reporter: a reporter id seen on a reporting device's own fix. */
export interface OwnReporterRow {
  provider: string;
  reporter_id: string;
  tracker_id: string | null;
  first_seen_at: Date;
}

/**
 * The rules, plus `missing`: not a rule in the spec's table but a flag on a
 * tracker's entry. While the flag is set an open `missing` condition holds the
 * last fix announced, so each new fix is announced once.
 */
export type RuleName = 'stale' | 'left-zone' | 'stranger-ping' | 'missing';

/** Same tiers as the notify dispatcher. */
export type AlertPriority = 'interrupt' | 'notice';

/** One location request made before alarming on a fix (trackers.location_asks). */
export interface LocationAskRow {
  fix_id: string;
  request_id: string;
  asked_at: Date;
}

export interface ConditionRow {
  id: string;
  tracker_id: string;
  rule: RuleName;
  priority: AlertPriority;
  opened_at: Date;
  opened_fix_id: string | null;
  announced_at: Date | null;
  /** The fix the last announcement was about (stranger-ping movement, missing). */
  announced_fix_id: string | null;
  last_reminded_at: Date | null;
  closed_at: Date | null;
  /**
   * The inputs a stranger-ping opened on (conditions.ts, OpenDecision); null
   * for other rules and for rows opened before it was kept.
   */
  decision: Record<string, unknown> | null;
}

// ── Rules file ────────────────────────────────────────────────────────────

export interface Zone {
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

export interface TrackerRuleEntry {
  /** By the vendor's tracker name (case-insensitive) or its id (exact). */
  match: { name?: string; id?: string };
  staleHours?: number;
  /** A key into `zones`. */
  zone?: string;
  /** false turns `stranger-ping` off for this tracker; it is on by default. */
  strangerPing?: boolean;
  /**
   * stranger-ping: the most any fix's bound may be, in meters (see bound.ts);
   * falls back to `jitterMeters` in this entry, then defaults.ceilingMeters.
   */
  ceilingMeters?: number;
  /** @deprecated The old name of `ceilingMeters`, still read when that is absent. */
  jitterMeters?: number;
  /** stranger-ping anchor: the median of this many newest own fixes; falls back to defaults.anchorFixes. */
  anchorFixes?: number;
  /** stranger-ping close: this many newest polled fixes back within their bounds of the anchor; falls back to defaults.closeFixes. */
  closeFixes?: number;
  /** A thing known to be gone: every new fix is announced at interrupt. */
  missing?: boolean;
  /** Estimate: a fix fits the cluster within max(clusterMeters, 3 x accuracy). */
  clusterMeters?: number;
  /** Estimate: this many consecutive non-fitting fixes end the walk back. */
  breakRun?: number;
  /** Leave weak trailing own fixes out of the anchor and the estimate; falls back to defaults. */
  ignoreWeakOwnFixes?: boolean;
  /** Weak trailing: an own fix's advertised_rssi at or below this (dBm, negative). */
  weakRssi?: number;
  /** Weak trailing: an earlier own fix stronger by at least this many dB. */
  weakDropDb?: number;
  /** Weak trailing: the earlier own fixes compared are at most this many minutes older. */
  weakWindowMinutes?: number;
  /** Weak trailing: an own fix at or above this speed (m/s) with no usable signal. */
  movingSpeed?: number;
  /** false turns the with-owner test and hold off for stranger-ping; falls back to defaults. */
  withOwner?: boolean;
  /** With-owner: base distance in meters between a phone position and the other fix. */
  withOwnerMeters?: number;
  /** With-owner: a phone position counts only this many minutes either side of the fix. */
  withOwnerMinutes?: number;
  /** With-owner: travel allowance, meters per second of time between the two, at the least. */
  withOwnerSpeed?: number;
  /** With-owner: the phone's own speed times this is the travel rate when that is more; 0 turns it off. */
  withOwnerSpeedFactor?: number;
  /** With-owner: the phone's speed counts up to this many meters per second. */
  withOwnerSpeedCap?: number;
  /** With-owner: the speed-scaled rate covers this many seconds of the gap; 0 turns it off. */
  withOwnerSpeedSeconds?: number;
  /** With-owner: how long an open may wait for a fresher phone position; 0 turns the hold off. */
  withOwnerHoldMinutes?: number;
  /** With-owner: false never asks the location module's devices for a fresh position; they stay in the test. */
  withOwnerAsk?: boolean;
  /** Newest own fix: how long before an other fix it may be and still keep that fix from opening stranger-ping. */
  newestOwnMinutes?: number;
}

export interface RulesDefaults {
  remindHours: number;
  defaultAccuracyMeters: number;
  staleHours: number;
  /** The stranger-ping ceiling; a rules file's `defaults.jitterMeters` is read into it when it is absent. */
  ceilingMeters: number;
  anchorFixes: number;
  closeFixes: number;
  clusterMeters: number;
  breakRun: number;
  ignoreWeakOwnFixes: boolean;
  weakRssi: number;
  weakDropDb: number;
  weakWindowMinutes: number;
  movingSpeed: number;
  withOwner: boolean;
  withOwnerMeters: number;
  withOwnerMinutes: number;
  withOwnerSpeed: number;
  withOwnerSpeedFactor: number;
  withOwnerSpeedCap: number;
  withOwnerSpeedSeconds: number;
  withOwnerHoldMinutes: number;
  withOwnerAsk: boolean;
  /** How long before an other fix the newest own fix may be and still keep it quiet. */
  newestOwnMinutes: number;
}

export interface Rules {
  zones: Record<string, Zone>;
  trackers: TrackerRuleEntry[];
  defaults: RulesDefaults;
}

export const DEFAULT_RULES_DEFAULTS: RulesDefaults = {
  remindHours: 24,
  defaultAccuracyMeters: 150,
  staleHours: 24,
  ceilingMeters: 75,
  anchorFixes: 5,
  closeFixes: 2,
  clusterMeters: 150,
  breakRun: 3,
  ignoreWeakOwnFixes: true,
  weakRssi: -88,
  weakDropDb: 10,
  weakWindowMinutes: 30,
  movingSpeed: 1,
  withOwner: true,
  withOwnerMeters: 75,
  withOwnerMinutes: 15,
  withOwnerSpeed: 5,
  withOwnerSpeedFactor: 1.5,
  withOwnerSpeedCap: 45,
  withOwnerSpeedSeconds: 120,
  withOwnerHoldMinutes: 5,
  withOwnerAsk: true,
  newestOwnMinutes: 30,
};
