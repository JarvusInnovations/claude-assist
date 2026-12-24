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
 * With the location module present (`fastify.location`), its registered
 * devices are owner phones in the with-owner test, and stranger-ping asks
 * them for a fresh position before it alarms: an answering position, or the
 * end of a request's pending time, evaluates that tracker at once.
 *
 * Degrade, don't fail: no credentials → routes only, nothing scheduled; no
 * rules file → poll and store, raise nothing; no notifier → poll, store and
 * record conditions, alerts off; no location module → the vendor's phones
 * only, nothing asked. Each says so once at boot.
 */

import type { FastifyInstance } from 'fastify';
import type postgres from 'postgres';
import {
  createPlugin,
  type HeartbeatRegistry,
  type LocationRequest,
  type LocationService,
  type NotifyDispatcher,
  type PluginOptions,
  type Scheduler,
  type TrackersPluginConfig,
} from '@jarvus/claude-assist-core';
import { ConditionEngine, type AlertSink } from './conditions.js';
import { TrackerHistory } from './history.js';
import { TrackerPoller } from './poller.js';
import { TileProvider } from './providers/tile.js';
import { RulesFile, type RulesSource } from './rules-file.js';
import { DEFAULT_MAP_TILES, registerTrackerRoutes } from './routes.js';
import { PgTrackerStore, type TrackerStore } from './store.js';
import type { TrackerProvider } from './types.js';

declare module 'fastify' {
  interface FastifyInstance {
    sql: postgres.Sql;
    scheduler: Scheduler;
    notify?: NotifyDispatcher;
    heartbeats?: HeartbeatRegistry;
    location?: LocationService;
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
  const location = fastify.location ?? null;
  const asks = new AskFollowUp(store, rules, fastify.log);
  const engine = new ConditionEngine(store, sink, fastify.log, {
    location,
    onAsked: (trackerId, requests) => asks.scheduleEnd(trackerId, requests),
  });
  asks.engine = engine;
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

  // Asking first: an answering position evaluates its tracker at once, and a
  // timer evaluates it when the request's pending time ends. Only while the
  // poll runs, because only then do the rules.
  if (location) {
    const off = location.on('position', (p) => {
      if (p.request_id) asks.answered(p.request_id);
    });
    fastify.addHook('onClose', async () => {
      off();
      asks.stop();
    });
  } else {
    fastify.log.info('Trackers: no location module; the vendor’s phones only, nothing is asked');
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
      location: Boolean(location),
    },
    'Trackers module loaded'
  );
});

/** Slack after a request's pending time ends before the timer evaluates, so it reads as ended. */
const ASK_TIMER_SLACK_MS = 1000;

/**
 * What follows a location ask: evaluate the tracker when an answering
 * position arrives, and once more when the request's pending time ends. The
 * trackers one request was made for are evaluated together, and trackers
 * whose timers end at the same moment share one timer, so the pushes they
 * raise can be grouped (specs/modules/trackers.md, "One push per event"). A
 * restart loses the timers and nothing else; the asks are rows.
 */
export class AskFollowUp {
  engine: ConditionEngine | null = null;
  /** One timer per end time, with the trackers it evaluates. */
  private readonly timers = new Map<number, { timer: ReturnType<typeof setTimeout>; trackers: Set<string> }>();

  constructor(
    private readonly store: TrackerStore,
    private readonly rules: RulesSource | null,
    private readonly log: FastifyInstance['log'],
    private readonly now: () => Date = () => new Date()
  ) {}

  /** One timer for the end of the latest pending request's time. */
  scheduleEnd(trackerId: string, requests: LocationRequest[]): void {
    const pending = requests.filter((r) => r.status === 'pending');
    if (pending.length === 0) return;
    const end = Math.max(...pending.map((r) => r.expires_at.getTime()));
    const existing = this.timers.get(end);
    if (existing) {
      existing.trackers.add(trackerId);
      return;
    }
    const delay = Math.max(0, end - this.now().getTime()) + ASK_TIMER_SLACK_MS;
    const trackers = new Set([trackerId]);
    const timer = setTimeout(() => {
      this.timers.delete(end);
      void this.evaluate(...trackers);
    }, delay);
    timer.unref?.();
    this.timers.set(end, { timer, trackers });
  }

  /** A position answering `requestId` was stored: evaluate the trackers it was asked for. */
  async answered(requestId: string): Promise<void> {
    try {
      const fixIds = await this.store.fixIdsForLocationRequest(requestId);
      const trackerIds = new Set<string>();
      for (const id of fixIds) {
        const fix = await this.store.getFix(id);
        if (fix) trackerIds.add(fix.tracker_id);
      }
      if (trackerIds.size > 0) await this.evaluate(...trackerIds);
    } catch (err) {
      this.log.warn({ err }, 'Trackers: could not evaluate on an answering position');
    }
  }

  /** Evaluate these trackers together, in one evaluation. */
  async evaluate(...trackerIds: string[]): Promise<void> {
    if (!this.engine || !this.rules || trackerIds.length === 0) return;
    try {
      const rules = await this.rules.current();
      if (!rules) return;
      const summary = await this.engine.evaluate(await this.store.listTrackers(), rules, this.now(), new Set(trackerIds));
      if (summary.notified > 0 || summary.opened > 0 || summary.closed > 0) {
        this.log.info({ trackers: trackerIds, summary }, 'Trackers: evaluated after a location ask');
      }
    } catch (err) {
      this.log.warn({ err, trackers: trackerIds }, 'Trackers: evaluation after a location ask failed');
    }
  }

  stop(): void {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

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
export {
  ConditionEngine,
  RULE_PRIORITY,
  LOCATION_ASK_REASON,
  locationPhoneId,
  type AlertSink,
  type ConditionEngineOptions,
  type EvaluationSummary,
} from './conditions.js';
export { RulesFile, RulesFileError, parseRules, type RulesSource } from './rules-file.js';
export { haversineMeters, zoneVerdict, isStale, matchRule } from './rules.js';
export { registerTrackerRoutes, DEFAULT_MAP_TILES, type MapTiles, type TrackerRoutesConfig } from './routes.js';
export { estimateLocation, weightedGeometricMedian, fixWeight, EPISODE_CAP, type Estimate, type EstimateFix } from './estimate.js';
export { classifyReporter, ownReporterIndex } from './reporters.js';
export {
  fixBoundMeters,
  fixReach,
  signalBoundMeters,
  signalRangeMeters,
  lagMeters,
  lagSeconds,
  MOVE_ERROR_SHARE,
  anchorRadiusMeters,
  ceilingFor,
  BOUND_FLOOR_METERS,
  ANCHOR_RADIUS_FLOOR_METERS,
  OWN_FIX_RADIUS_METERS,
  UNKNOWN_SPEED_MPS,
  type BoundFix,
  type ReachFix,
  type FixReach,
} from './bound.js';
export {
  isWeakTrailingOwnFix,
  weakTrailingOwnFixIds,
  weakFixSettings,
  advertisedRssi,
  isMoving,
  type WeakFixSettings,
  type WeakFixThresholds,
} from './weak-fix.js';
