/**
 * Location routes (specs/modules/location.md, "HTTP surface").
 *
 * For the app:
 *   PUT    /location/devices/:device_id      register or re-register (upsert)
 *   DELETE /location/devices/:device_id      retire
 *   POST   /location/positions               one position, or { positions: [...] }
 *
 * For the agent and the admin UI:
 *   GET  /location/devices                   each device, its newest position and age, can_ask
 *   GET  /location/positions?device_id=&since=&until=&limit=   the trail, newest first
 *   POST /location/requests?wait=<seconds>   ask now (reason `agent`), optionally wait
 *   GET  /location/requests?since=&limit=    recent requests and how each ended
 *
 * No route returns a push token. The routes carry the host's trust; the module
 * adds no authentication of its own.
 */

import type { FastifyPluginAsync } from 'fastify';
import type { LocationPosition } from '@jarvus/claude-assist-core';
import { toPosition, type LocationModule } from './service.js';
import { judgeDevice, judgePosition, MAX_BATCH } from './validate.js';

export interface LocationRoutesConfig {
  location: LocationModule;
  now?: () => Date;
}

/** The longest `wait` a caller may ask for. */
export const MAX_WAIT_SECONDS = 30;

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const deviceParams = {
  type: 'object',
  required: ['device_id'],
  properties: { device_id: { type: 'string', pattern: UUID_PATTERN } },
} as const;

function parseDate(value: string | undefined): Date | undefined | null {
  if (value === undefined) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

const limitOf = (value: string | undefined) => Math.min(parseInt(value ?? String(DEFAULT_LIMIT), 10), MAX_LIMIT);

export const registerLocationRoutes: FastifyPluginAsync<LocationRoutesConfig> = async (
  fastify,
  { location, now = () => new Date() }
) => {
  // ── for the app ─────────────────────────────────────────────────────────

  fastify.put<{ Params: { device_id: string } }>(
    '/location/devices/:device_id',
    { schema: { params: deviceParams } },
    async (request, reply) => {
      const judged = judgeDevice(request.body);
      if (!judged.ok) {
        reply.status(400);
        return { error: judged.error };
      }
      const deviceId = request.params.device_id.toLowerCase();
      const { device, created } = await location.register({ deviceId, ...judged.value });
      const latest = device.last_position_id ? await location.store.getPosition(device.last_position_id) : null;
      reply.status(created ? 201 : 200);
      return { device: publicDevice(location, device, latest, now()), created };
    }
  );

  fastify.delete<{ Params: { device_id: string } }>(
    '/location/devices/:device_id',
    { schema: { params: deviceParams } },
    async (request, reply) => {
      const done = await location.retire(request.params.device_id.toLowerCase());
      if (!done) {
        reply.status(404);
        return { error: 'Device not found' };
      }
      reply.status(204);
      return reply.send();
    }
  );

  fastify.post('/location/positions', async (request, reply) => {
    const body = request.body as unknown;
    const at = now();

    // The batch form: each position judged on its own.
    if (typeof body === 'object' && body !== null && !Array.isArray(body) && 'positions' in body) {
      const list = (body as { positions: unknown }).positions;
      if (!Array.isArray(list) || list.length === 0 || list.length > MAX_BATCH) {
        reply.status(400);
        return { error: `positions must be a list of 1 to ${MAX_BATCH} positions` };
      }
      let stored = 0;
      let replayed = 0;
      const rejected: Array<{ index: number; status: 400 | 404; error: string }> = [];
      for (const [index, item] of list.entries()) {
        const judged = judgePosition(item, at);
        if (!judged.ok) {
          rejected.push({ index, status: 400, error: judged.error });
          continue;
        }
        const result = await location.report(judged.value);
        if (!result) {
          rejected.push({ index, status: 404, error: 'Device not registered' });
          continue;
        }
        if (result.created) stored++;
        else replayed++;
      }
      reply.status(200);
      return { stored, replayed, rejected };
    }

    const judged = judgePosition(body, at);
    if (!judged.ok) {
      reply.status(400);
      return { error: judged.error };
    }
    const result = await location.report(judged.value);
    if (!result) {
      reply.status(404);
      return { error: 'Device not registered' };
    }
    reply.status(result.created ? 201 : 200);
    return { position: result.position, replayed: !result.created };
  });

  // ── for the agent and the admin UI ──────────────────────────────────────

  fastify.get('/location/devices', async () => {
    const at = now();
    const rows = await location.store.listDevices();
    const devices = [];
    for (const d of rows) {
      const latest = d.last_position_id ? await location.store.getPosition(d.last_position_id) : null;
      devices.push(publicDevice(location, d, latest, at));
    }
    return { devices, count: devices.length };
  });

  fastify.get<{ Querystring: { device_id?: string; since?: string; until?: string; limit?: string } }>(
    '/location/positions',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            device_id: { type: 'string', pattern: UUID_PATTERN },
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
      const positions = await location.positions({
        ...(request.query.device_id ? { deviceId: request.query.device_id.toLowerCase() } : {}),
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        limit: limitOf(request.query.limit),
      });
      return { positions, count: positions.length };
    }
  );

  fastify.post<{ Querystring: { wait?: string } }>(
    '/location/requests',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { wait: { type: 'string', pattern: '^[0-9]+$' } },
        },
      },
    },
    async (request, reply) => {
      const wait = request.query.wait === undefined ? 0 : parseInt(request.query.wait, 10);
      if (wait > MAX_WAIT_SECONDS) {
        reply.status(400);
        return { error: `wait must be at most ${MAX_WAIT_SECONDS} seconds` };
      }
      const asked = await location.request('agent');
      const ids = asked.map((r) => r.id);
      // Never hold a caller past requestSeconds.
      const waitMs = Math.min(wait, location.requestSeconds) * 1000;
      if (waitMs > 0) await location.waitForAnswers(asked.filter((r) => r.status === 'pending').map((r) => r.id), waitMs);
      const requests = waitMs > 0 ? await location.requests(ids) : asked;
      const positions: LocationPosition[] = [];
      if (waitMs > 0) {
        for (const r of requests) {
          if (!r.position_id) continue;
          const p = await location.store.getPosition(r.position_id);
          if (p) positions.push(toPosition(p));
        }
      }
      return { requests, positions };
    }
  );

  fastify.get<{ Querystring: { since?: string; limit?: string } }>(
    '/location/requests',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            since: { type: 'string' },
            limit: { type: 'string', pattern: '^[0-9]+$' },
          },
        },
      },
    },
    async (request, reply) => {
      const since = parseDate(request.query.since);
      if (since === null) {
        reply.status(400);
        return { error: 'since must be an ISO-8601 timestamp' };
      }
      const requests = await location.listRequests({ ...(since ? { since } : {}), limit: limitOf(request.query.limit) });
      return { requests, count: requests.length };
    }
  );
};

/** A device as the routes show it: never its push token. */
function publicDevice(
  location: LocationModule,
  d: Parameters<LocationModule['toDevice']>[0],
  latest: Parameters<LocationModule['toDevice']>[1],
  now: Date
) {
  const { latest: last, ...rest } = location.toDevice(d, latest);
  return {
    ...rest,
    retired_at: d.retired_at,
    last_position: last,
    age_seconds: last ? Math.max(0, Math.round((now.getTime() - last.at.getTime()) / 1000)) : null,
  };
}

