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
  /** null when the vendor returned no state for it. */
  lastFix: ProviderFix | null;
}

/** A tracker vendor (or, later, a local presence listener) behind one seam. */
export interface TrackerProvider {
  readonly id: string;
  listTrackers(): Promise<ProviderTracker[]>;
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
  first_seen_at: Date;
  last_polled_at: Date;
  missing_since: Date | null;
  last_fix_id: string | null;
  last_fix_at: Date | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_accuracy_meters: number | null;
  last_reported_by: string | null;
}

export interface FixRow {
  id: string;
  tracker_id: string;
  fix_at: Date;
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  reported_by: string | null;
  observed_at: Date;
  details: Record<string, unknown>;
}

export type RuleName = 'stale' | 'left-zone';

/** Same tiers as the notify dispatcher. */
export type AlertPriority = 'interrupt' | 'notice';

export interface ConditionRow {
  id: string;
  tracker_id: string;
  rule: RuleName;
  priority: AlertPriority;
  opened_at: Date;
  opened_fix_id: string | null;
  announced_at: Date | null;
  last_reminded_at: Date | null;
  closed_at: Date | null;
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
}

export interface RulesDefaults {
  remindHours: number;
  defaultAccuracyMeters: number;
  staleHours: number;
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
};
