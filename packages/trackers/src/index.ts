/**
 * Trackers module — a location log for the owner's Bluetooth trackers, kept in
 * the instance's own database, with alerts on what the vendor's app does not
 * raise: a tracker that has gone quiet, one that has left its zone, and one a
 * stranger's phone found somewhere it was not left.
 * See specs/modules/trackers.md.
 *
 * Wiring: providers (the vendor behind one seam) → a scheduled poll that
 * stores every new fix → the stale / left-zone rules from the instance's rules
 * file → fastify.notify on transitions. The poll beats the `trackers:poll`
 * heartbeat on success only, so a poller that stops being able to ask is
 * reported by staleness, never confused with a tracker that went quiet.
 *
 * Degrade, don't fail: no credentials → routes only, nothing scheduled; no
 * rules file → poll and store, raise nothing; no notifier → poll, store and
 * record conditions, alerts off. Each says so once at boot.
 */

import type { FastifyInstance } from 'fastify';
import type postgres from 'postgres';
import {
  createPlugin,
  type HeartbeatRegistry,
  type NotifyDispatcher,
  type PluginOptions,
  type Scheduler,
  type TrackersPluginConfig,
} from '@jarvus/claude-assist-core';
import { ConditionEngine, type AlertSink } from './conditions.js';
import { TrackerHistory } from './history.js';
import { TrackerPoller } from './poller.js';
import { TileProvider } from './providers/tile.js';
import { RulesFile } from './rules-file.js';
import { DEFAULT_MAP_TILES, registerTrackerRoutes } from './routes.js';
import { PgTrackerStore, type TrackerStore } from './store.js';
import type { TrackerProvider } from './types.js';

declare module 'fastify' {
  interface FastifyInstance {
    sql: postgres.Sql;
    scheduler: Scheduler;
    notify?: NotifyDispatcher;
    heartbeats?: HeartbeatRegistry;
  }
}

/** The scheduler task and the heartbeat share this name. */
export const TRACKERS_POLL = 'trackers:poll';

/** The history task and its own heartbeat share this name. */
export const TRACKERS_HISTORY = 'trackers:history';

const DEFAULT_POLL_MINUTES = 5;
const DEFAULT_HISTORY_HOURS = 6;

/** A cron for "every N minutes". Sub-hour values divide the hour; longer ones round to whole hours. */
export function pollCron(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  if (m < 60) return `*/${m} * * * *`;
  const hours = Math.min(24, Math.max(1, Math.round(m / 60)));
  return hours >= 24 ? '0 0 * * *' : `0 */${hours} * * *`;
}

/** Six poll intervals, at least 30 minutes. */
export function heartbeatThreshold(minutes: number): string {
  return `${Math.max(30, 6 * Math.max(1, Math.round(minutes)))} minutes`;
}

/** Four history intervals: one failed run is not news, a day of them is. */
export function historyHeartbeatThreshold(hours: number): string {
  return `${4 * Math.max(1, Math.round(hours))} hours`;
}

export default createPlugin('trackers', async (fastify: FastifyInstance, options: PluginOptions) => {
  const config: TrackersPluginConfig = options.trackersConfig ?? {};
  const store: TrackerStore = new PgTrackerStore(fastify.sql);

  const sink: AlertSink | null = fastify.notify
    ? {
        async send(input) {
          const result = await fastify.notify!.notify(input);
          if (result.status === 'error') {
            throw new Error(`notify failed: ${(result.errors ?? []).join('; ') || 'unknown'}`);
          }
        },
      }
    : null;

  // Built before the routes, which read it for `watched`; it reads the file
  // lazily, so an unconfigured boot stays quiet.
  const rules: RulesFile | null = config.rulesFile
    ? new RulesFile(config.rulesFile, fastify.log, async (problem) => {
        try {
          await sink?.send({
            priority: 'notice',
            title: 'Trackers: rules file did not parse',
            body: `${problem}. Keeping the last good rules.`,
          });
        } catch (err) {
          fastify.log.warn({ err }, 'Trackers: could not send the rules-file notice');
        }
      })
    : null;

  await fastify.register(registerTrackerRoutes, {
    store,
    rules,
    map: {
      tileUrl: config.mapTileUrl || DEFAULT_MAP_TILES.tileUrl,
      attribution: config.mapTileAttribution || DEFAULT_MAP_TILES.attribution,
    },
  });

  const providers: TrackerProvider[] = [];
  if (config.tileEmail && config.tilePassword) {
    providers.push(
      new TileProvider({ email: config.tileEmail, password: config.tilePassword }, store, fastify.log)
    );
  }
  if (providers.length === 0) {
    fastify.log.info(
      'Trackers: no provider configured (TRACKERS_TILE_EMAIL and TRACKERS_TILE_PASSWORD are both needed); routes only, nothing scheduled'
    );
    return;
  }

  if (!sink) {
    fastify.log.warn('Trackers: fastify.notify is absent; polling and storing, alerts are off');
  }
  if (rules) {
    await rules.current();
  } else {
    fastify.log.info(
      'Trackers: TRACKERS_RULES_FILE unset; polling and storing, raising nothing, no vendor history (nothing is watched)'
    );
  }

  const minutes = config.pollMinutes ?? DEFAULT_POLL_MINUTES;
  const threshold = heartbeatThreshold(minutes);
  const engine = new ConditionEngine(store, sink, fastify.log);
  const poller = new TrackerPoller(
    providers,
    store,
    engine,
    rules,
    async () => {
      await fastify.heartbeats?.beat(TRACKERS_POLL, { threshold });
    },
    fastify.log
  );

  if (config.disableSync) {
    fastify.log.info('Trackers: polling disabled via config; routes only');
    return;
  }

  // A poller that silently dies is the failure this module exists to catch in
  // a vendor; it is held to the same rule. Registered here, beaten on success.
  await fastify.heartbeats?.register({ name: TRACKERS_POLL, threshold });

  fastify.scheduler.register({
    name: TRACKERS_POLL,
    schedule: pollCron(minutes),
    runOnStartup: true,
    handler: async () => {
      const result = await poller.pollOnce();
      if (result?.ok && (result.newFixes > 0 || (result.rules?.notified ?? 0) > 0)) {
        fastify.log.info({ result }, 'Trackers: poll complete');
      }
    },
  });

  // Filling gaps from vendor history: its own task and its own heartbeat,
  // watched trackers only, so nothing to do without a rules file.
  const historyHours = config.historyHours ?? DEFAULT_HISTORY_HOURS;
  const historyThreshold = historyHeartbeatThreshold(historyHours);
  const history = new TrackerHistory(
    providers,
    store,
    rules,
    async () => {
      await fastify.heartbeats?.beat(TRACKERS_HISTORY, { threshold: historyThreshold });
    },
    fastify.log
  );
  const historyOn = historyHours > 0 && rules !== null && history.available;
  if (historyOn) {
    await fastify.heartbeats?.register({ name: TRACKERS_HISTORY, threshold: historyThreshold });
    fastify.scheduler.register({
      name: TRACKERS_HISTORY,
      schedule: pollCron(historyHours * 60),
      runOnStartup: true,
      handler: async () => {
        const result = await history.runOnce();
        if (result && (result.newFixes > 0 || result.failed.length > 0)) {
          fastify.log.info(
            { asked: result.asked, synced: result.synced, newFixes: result.newFixes, failed: result.failed.length },
            'Trackers: history run complete'
          );
        }
      },
    });
  }

  fastify.log.info(
    {
      providers: providers.map((p) => p.id),
      pollMinutes: minutes,
      historyHours: historyOn ? historyHours : 0,
      rules: Boolean(rules),
      alerts: Boolean(sink),
    },
    'Trackers module loaded'
  );
});

export * from './types.js';
export {
  TileProvider,
  normalizeTimestamp,
  TILE_PROVIDER_ID,
  TILE_REPORTER_KIND,
  TILE_HISTORY_CAP,
  TILE_HISTORY_WINDOW_MS,
  type ClientIdStore,
  type FetchLike,
} from './providers/tile.js';
export { PgTrackerStore, type TrackerStore } from './store.js';
export { MemoryTrackerStore } from './memory-store.js';
export { TrackerPoller, type PollResult } from './poller.js';
export { TrackerHistory, HISTORY_BACKFILL_MS, HISTORY_OVERLAP_MS, type HistoryResult, type HistoryFailure } from './history.js';
export { ConditionEngine, RULE_PRIORITY, type AlertSink, type EvaluationSummary } from './conditions.js';
export { RulesFile, RulesFileError, parseRules, type RulesSource } from './rules-file.js';
export { haversineMeters, zoneVerdict, isStale, matchRule } from './rules.js';
export { registerTrackerRoutes, DEFAULT_MAP_TILES, type MapTiles, type TrackerRoutesConfig } from './routes.js';
export { estimateLocation, weightedGeometricMedian, fixWeight, EPISODE_CAP, type Estimate, type EstimateFix } from './estimate.js';
export { classifyReporter, ownReporterIndex } from './reporters.js';
export {
  isWeakTrailingOwnFix,
  weakTrailingOwnFixIds,
  weakFixSettings,
  advertisedRssi,
  type WeakFixSettings,
  type WeakFixThresholds,
} from './weak-fix.js';
