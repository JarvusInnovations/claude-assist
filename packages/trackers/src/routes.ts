/**
 * Trackers routes — read-only, for the agent and the admin UI.
 *
 *   GET /trackers                          every tracker, its newest fix, age and
 *                                          reporter_class, open conditions, watched,
 *                                          is_reporter; plus the map's tile server
 *   GET /trackers/:id/fixes?since=&until=&limit=   the log, newest first, each fix
 *                                          with its reported_by, reporter_class and
 *                                          allowlisted details
 *   GET /trackers/:id/estimate?since=      where it probably is
 *   GET /trackers/motion                   every tracker with a fix in the last
 *                                          hour: moving, speed, heading, trail
 *   GET /trackers/conditions?open=true     open (and, without the flag, recent) conditions
 *
 * The module never holds the vendor payload, so there is nothing to strip here:
 * a fix carries only the named fields its provider handed over.
 */

import type { FastifyPluginAsync } from 'fastify';
import type { TrackerStore } from './store.js';
import type { ConditionRow, FixRow, TrackerRow } from './types.js';
import { DEFAULT_RULES_DEFAULTS } from './types.js';
import { mapUrl, matchRule } from './rules.js';
import type { RulesSource } from './rules-file.js';
import { classifyReporter, ownReporterIndex, type OwnReporters } from './reporters.js';
import { EPISODE_CAP, estimateLocation } from './estimate.js';
import { weakFixSettings } from './weak-fix.js';
import { ceilingFor } from './bound.js';
import { MOTION_FIX_CAP, MOTION_WINDOW_MINUTES, trackerMotion } from './motion.js';

/** The street tile server the admin map draws on, and the attribution it must show. */
export interface MapTiles {
  tileUrl: string;
  attribution: string;
}

/** OpenStreetMap's standard tile server. Overridable: TRACKERS_MAP_TILE_URL / _ATTRIBUTION. */
export const DEFAULT_MAP_TILES: MapTiles = {
  tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
};

export interface TrackerRoutesConfig {
  store: TrackerStore;
  now?: () => Date;
  /** Decides `watched`; null or absent: nothing is watched. */
  rules?: RulesSource | null;
  map?: MapTiles;
}

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const MAX_OPEN_CONDITIONS = 1000;

function newestFix(t: TrackerRow, now: Date, own: OwnReporters) {
  if (!t.last_fix_at || t.last_latitude === null || t.last_longitude === null) return null;
  return {
    at: t.last_fix_at,
    latitude: t.last_latitude,
    longitude: t.last_longitude,
    accuracy_meters: t.last_accuracy_meters,
    reported_by: t.last_reported_by,
    reporter_class: classifyReporter(t.last_reported_by, own.get(t.provider)),
    age_seconds: Math.max(0, Math.round((now.getTime() - t.last_fix_at.getTime()) / 1000)),
    map_url: mapUrl({ latitude: t.last_latitude, longitude: t.last_longitude }),
  };
}

function parseDate(value: string | undefined): Date | undefined | null {
  if (value === undefined) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const registerTrackerRoutes: FastifyPluginAsync<TrackerRoutesConfig> = async (
  fastify,
  { store, now = () => new Date(), rules = null, map = DEFAULT_MAP_TILES }
) => {
  const withClass = (f: FixRow, own: OwnReporters, provider: string) => ({
    ...f,
    reporter_class: classifyReporter(f.reported_by, own.get(provider)),
  });

  fastify.get('/trackers', async () => {
    const at = now();
    const [trackers, open, ownRows, currentRules] = await Promise.all([
      store.listTrackers(),
      store.listConditions({ openOnly: true, limit: MAX_OPEN_CONDITIONS }),
      store.listOwnReporters(),
      rules ? rules.current() : Promise.resolve(null),
    ]);
    const own = ownReporterIndex(ownRows);
    const byTracker = new Map<string, ConditionRow[]>();
    for (const c of open) {
      const list = byTracker.get(c.tracker_id) ?? [];
      list.push(c);
      byTracker.set(c.tracker_id, list);
    }
    return {
      trackers: trackers.map((t) => ({
        id: t.id,
        provider: t.provider,
        provider_tracker_id: t.provider_tracker_id,
        name: t.name,
        kind: t.kind,
        is_reporter: t.is_reporter,
        watched: currentRules ? matchRule(t, currentRules) !== null : false,
        first_seen_at: t.first_seen_at,
        last_polled_at: t.last_polled_at,
        missing_since: t.missing_since,
        last_fix: newestFix(t, at, own),
        open_conditions: byTracker.get(t.id) ?? [],
      })),
      count: trackers.length,
      map: { tile_url: map.tileUrl, attribution: map.attribution },
    };
  });

  // Moving, and its trail: one read of every tracker's last hour, judged per
  // tracker with its own ceiling and weak trailing settings. See motion.ts.
  fastify.get('/trackers/motion', async () => {
    const at = now();
    const since = new Date(at.getTime() - MOTION_WINDOW_MINUTES * 60_000);
    const [trackers, recent, ownRows, currentRules] = await Promise.all([
      store.listTrackers(),
      store.recentFixes(since, MOTION_FIX_CAP),
      store.listOwnReporters(),
      rules ? rules.current() : Promise.resolve(null),
    ]);
    const own = ownReporterIndex(ownRows);
    const defaults = currentRules?.defaults ?? DEFAULT_RULES_DEFAULTS;
    const byTracker = new Map<string, FixRow[]>();
    for (const f of recent) {
      const list = byTracker.get(f.tracker_id) ?? [];
      list.push(f);
      byTracker.set(f.tracker_id, list);
    }
    const out = [];
    for (const t of trackers) {
      const fixes = byTracker.get(t.id);
      if (!fixes || fixes.length === 0) continue;
      const entry = currentRules ? matchRule(t, currentRules) : null;
      const motion = trackerMotion(
        fixes.map((f) => withClass(f, own, t.provider)),
        at,
        { ceilingMeters: ceilingFor(entry, defaults), weak: weakFixSettings(entry, defaults) }
      );
      out.push({ tracker_id: t.id, name: t.name, ...motion });
    }
    return { at, window_minutes: MOTION_WINDOW_MINUTES, trackers: out };
  });

  fastify.get<{ Querystring: { open?: string; limit?: string } }>(
    '/trackers/conditions',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            open: { type: 'string', enum: ['true', 'false'] },
            limit: { type: 'string', pattern: '^[0-9]+$' },
          },
        },
      },
    },
    async (request) => {
      const limit = Math.min(parseInt(request.query.limit ?? '100', 10), 1000);
      const conditions = await store.listConditions({ openOnly: request.query.open === 'true', limit });
      return { conditions, count: conditions.length };
    }
  );

  fastify.get<{
    Params: { id: string };
    Querystring: { since?: string; until?: string; limit?: string };
  }>(
    '/trackers/:id/fixes',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            since: { type: 'string' },
            until: { type: 'string' },
            limit: { type: 'string', pattern: '^[0-9]+$' },
          },
        },
      },
    },
    async (request, reply) => {
      const since = parseDate(request.query.since);
      const until = parseDate(request.query.until);
      if (since === null || until === null) {
        reply.status(400);
        return { error: 'since and until must be ISO-8601 timestamps' };
      }
      const tracker = await store.getTracker(request.params.id);
      if (!tracker) {
        reply.status(404);
        return { error: 'Tracker not found' };
      }
      const limit = Math.min(parseInt(request.query.limit ?? '100', 10), 1000);
      const [fixes, ownRows] = await Promise.all([
        store.listFixes(tracker.id, {
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
          limit,
        }),
        store.listOwnReporters(),
      ]);
      const own = ownReporterIndex(ownRows);
      return {
        tracker_id: tracker.id,
        name: tracker.name,
        fixes: fixes.map((f) => withClass(f, own, tracker.provider)),
        count: fixes.length,
      };
    }
  );

  // Where it probably is: the episode is found by walking back from the newest
  // fix over the newest 500 (since `since`, when given). See estimate.ts.
  fastify.get<{ Params: { id: string }; Querystring: { since?: string } }>(
    '/trackers/:id/estimate',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { since: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const since = parseDate(request.query.since);
      if (since === null) {
        reply.status(400);
        return { error: 'since must be an ISO-8601 timestamp' };
      }
      const tracker = await store.getTracker(request.params.id);
      if (!tracker) {
        reply.status(404);
        return { error: 'Tracker not found' };
      }
      const [ownRows, currentRules] = await Promise.all([
        store.listOwnReporters(),
        rules ? rules.current() : Promise.resolve(null),
      ]);
      const own = ownReporterIndex(ownRows);
      const fixes = await store.listFixes(tracker.id, { ...(since ? { since } : {}), limit: EPISODE_CAP });
      const defaults = currentRules?.defaults ?? DEFAULT_RULES_DEFAULTS;
      const entry = currentRules ? matchRule(tracker, currentRules) : null;
      const estimate = estimateLocation(
        fixes.map((f) => withClass(f, own, tracker.provider)),
        {
          fallbackAccuracyMeters: defaults.defaultAccuracyMeters,
          clusterMeters: entry?.clusterMeters ?? defaults.clusterMeters,
          breakRun: entry?.breakRun ?? defaults.breakRun,
          weak: weakFixSettings(entry, defaults),
        }
      );
      return { tracker_id: tracker.id, name: tracker.name, ...estimate };
    }
  );
};
