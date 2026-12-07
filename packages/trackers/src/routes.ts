/**
 * Trackers routes — read-only, for the agent and the admin UI.
 *
 *   GET /trackers                          every tracker, its newest fix and age, open conditions
 *   GET /trackers/:id/fixes?since=&until=&limit=   the log, newest first, each fix
 *                                          with its reported_by and allowlisted details
 *   GET /trackers/conditions?open=true     open (and, without the flag, recent) conditions
 *
 * The module never holds the vendor payload, so there is nothing to strip here:
 * a fix carries only the named fields its provider handed over.
 */

import type { FastifyPluginAsync } from 'fastify';
import type { TrackerStore } from './store.js';
import type { ConditionRow, TrackerRow } from './types.js';
import { mapUrl } from './rules.js';

export interface TrackerRoutesConfig {
  store: TrackerStore;
  now?: () => Date;
}

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const MAX_OPEN_CONDITIONS = 1000;

function newestFix(t: TrackerRow, now: Date) {
  if (!t.last_fix_at || t.last_latitude === null || t.last_longitude === null) return null;
  return {
    at: t.last_fix_at,
    latitude: t.last_latitude,
    longitude: t.last_longitude,
    accuracy_meters: t.last_accuracy_meters,
    reported_by: t.last_reported_by,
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
  { store, now = () => new Date() }
) => {
  fastify.get('/trackers', async () => {
    const at = now();
    const [trackers, open] = await Promise.all([
      store.listTrackers(),
      store.listConditions({ openOnly: true, limit: MAX_OPEN_CONDITIONS }),
    ]);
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
        first_seen_at: t.first_seen_at,
        last_polled_at: t.last_polled_at,
        missing_since: t.missing_since,
        last_fix: newestFix(t, at),
        open_conditions: byTracker.get(t.id) ?? [],
      })),
      count: trackers.length,
    };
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
      const fixes = await store.listFixes(tracker.id, {
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        limit,
      });
      return { tracker_id: tracker.id, name: tracker.name, fixes, count: fixes.length };
    }
  );
};
