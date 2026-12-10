import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import postgres from 'postgres';
import { createScheduler } from '@jarvus/claude-assist-core';
import sessionsPlugin, {
  registerPublicShareRoutes,
  TranscriptReader,
  DEFAULT_SESSION_IGNORE_MARKERS,
} from '@jarvus/claude-assist-sessions';
import googlePlugin from '@jarvus/claude-assist-google';
import capturePlugin from '@jarvus/claude-assist-capture';
import kitchenPlugin from '@jarvus/claude-assist-kitchen';
import trainingPlugin from '@jarvus/claude-assist-training';
import slackUrgencyPlugin from '@jarvus/claude-assist-slack-urgency';
import briefingPlugin from '@jarvus/claude-assist-briefing';
import chatPlugin, { parseContextCommands, parseHandoffAuthors, parseHandoffEvents } from '@jarvus/claude-assist-chat';
import notifyPlugin from '@jarvus/claude-assist-notify';
import sessionSpawnPlugin, { parseSpawnCommand } from '@jarvus/claude-assist-session-spawn';
import pagesPlugin, { registerPagesPublicRoutes } from '@jarvus/claude-assist-pages';
import ledgerPlugin from '@jarvus/claude-assist-ledger';
import approvalsPlugin from '@jarvus/claude-assist-approvals';
import invokerPlugin from '@jarvus/claude-assist-invoker';
import financePlugin from '@jarvus/claude-assist-finance';
import locationPlugin from '@jarvus/claude-assist-location';
import trackersPlugin from '@jarvus/claude-assist-trackers';
import { registerScreenRoutes } from '@jarvus/claude-assist-screen';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import envPlugin from './plugins/env.js';
import { resolveUnmatched } from './not-found.js';
import type {
  CoverageLedgerConfig,
  LedgerPluginConfig,
  ModelTier,
} from '@jarvus/claude-assist-core';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Parse NOTIFY_COVERAGE_LEDGERS — a JSON array of
 * `{name, threshold, path}` — into ledger registrations. Malformed config is
 * logged and treated as empty rather than failing boot.
 */
function parseCoverageLedgers(
  raw: string | undefined,
  log: FastifyBaseLogger,
): CoverageLedgerConfig[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
    return parsed.map((entry) => {
      const { name, threshold, path } = entry as Record<string, unknown>;
      if (typeof name !== 'string' || typeof threshold !== 'string' || typeof path !== 'string') {
        throw new Error('each ledger needs string name, threshold, and path');
      }
      return { name, threshold, path };
    });
  } catch (err) {
    log.error({ err }, 'NOTIFY_COVERAGE_LEDGERS is malformed — no coverage ledgers registered');
    return [];
  }
}

/**
 * Parse LEDGER_EXTRA_RULES — a JSON array of extraction-rule specs for this
 * instance's own CLIs. The committed ruleset covers tools any instance is
 * likely to run; a private CLI's name is instance data and enters here rather
 * than through a patch to the ruleset.
 *
 * Malformed config logs and yields no rules rather than failing boot: an
 * under-populated ledger is visible and recoverable (fix the config, bump
 * LEDGER_RULES_VERSION_SUFFIX, re-derive); a host that won't start is neither.
 */
function parseLedgerExtraRules(
  raw: string | undefined,
  log: FastifyBaseLogger,
): NonNullable<LedgerPluginConfig['extraRules']> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
    return parsed.map((entry) => {
      const spec = entry as Record<string, unknown>;
      for (const field of ['name', 'tool', 'pattern', 'actionType', 'targetSystem']) {
        if (typeof spec[field] !== 'string') {
          throw new Error(`each rule needs a string ${field}`);
        }
      }
      return spec as unknown as NonNullable<LedgerPluginConfig['extraRules']>[number];
    });
  } catch (err) {
    log.error({ err }, 'LEDGER_EXTRA_RULES is malformed — no instance rules registered');
    return [];
  }
}

/**
 * Parse a JSON object of numeric values (per-task budgets). Malformed config
 * is logged and treated as absent rather than failing boot — a typo in a
 * budget must not take the whole instance down.
 */
function parseNumberMap(
  raw: string | undefined,
  varName: string,
  log: FastifyBaseLogger,
): Record<string, number> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('expected a JSON object');
    }
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${key} must be a number`);
      }
      out[key] = value;
    }
    return out;
  } catch (err) {
    log.error({ err }, `${varName} is malformed — ignoring it`);
    return undefined;
  }
}

/**
 * Parse a JSON argv array (the same convention as CHAT_CONTEXT_COMMANDS /
 * SESSION_SPAWN_CMD). Malformed config logs and yields undefined rather than
 * failing boot — the module it feeds reports itself unconfigured, which is a
 * visible, fixable state.
 */
function parseArgvArray(
  raw: string | undefined,
  varName: string,
  log: FastifyBaseLogger,
): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      throw new Error('expected a JSON array of strings');
    }
    return parsed as string[];
  } catch (err) {
    log.error({ err }, `${varName} is malformed — ignoring it`);
    return undefined;
  }
}

/** Parse the model price-override map (USD per million tokens). */
function parsePriceMap(
  raw: string | undefined,
  log: FastifyBaseLogger,
): Record<string, { input: number; output: number; cacheWrite?: number; cacheRead?: number }> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('expected a JSON object');
    }
    const out: Record<string, { input: number; output: number }> = {};
    for (const [model, value] of Object.entries(parsed)) {
      const price = value as { input?: unknown; output?: unknown };
      if (typeof price.input !== 'number' || typeof price.output !== 'number') {
        throw new Error(`${model} needs numeric input and output prices`);
      }
      out[model] = value as { input: number; output: number };
    }
    return out;
  } catch (err) {
    log.error({ err }, 'MODEL_PRICES is malformed — using the built-in price table');
    return undefined;
  }
}

/** Collect the per-tier model overrides that are actually set. */
function resolveTierOverrides(app: FastifyInstance): Partial<Record<ModelTier, string>> {
  const pairs: Array<[ModelTier, string | undefined]> = [
    ['classify', app.config.MODEL_TIER_CLASSIFY],
    ['extract', app.config.MODEL_TIER_EXTRACT],
    ['vision', app.config.MODEL_TIER_VISION],
    ['synthesize', app.config.MODEL_TIER_SYNTHESIZE],
  ];
  return Object.fromEntries(pairs.filter(([, v]) => v !== undefined)) as Partial<
    Record<ModelTier, string>
  >;
}

/**
 * Resolve the owner's agent-repo path for the notify module. Prefers
 * NOTIFY_AGENT_REPO_PATH, honors the deprecated NOTIFY_HARI_REPO_PATH alias
 * (with a startup warning) so existing deploys keep working, and finally falls
 * back to AGENT_REPO_PATH.
 */
function resolveAgentRepoPath(app: FastifyInstance): string | undefined {
  if (app.config.NOTIFY_AGENT_REPO_PATH) return app.config.NOTIFY_AGENT_REPO_PATH;
  if (app.config.NOTIFY_HARI_REPO_PATH) {
    app.log.warn(
      'NOTIFY_HARI_REPO_PATH is deprecated — rename it to NOTIFY_AGENT_REPO_PATH; the old name will be removed in a future release',
    );
    return app.config.NOTIFY_HARI_REPO_PATH;
  }
  return app.config.AGENT_REPO_PATH;
}

// Create Fastify instance
// Note: LOG_LEVEL read from process.env here since env plugin isn't loaded yet.
// Pretty-print only for an interactive terminal (or an explicit opt-in via
// LOG_PRETTY=1) - NODE_ENV=development is set in the live .env regardless of
// how the process is run, so gating on it made pino-pretty (with ANSI color
// codes) always fire, including under systemd where stdout goes straight to
// journald. Raw ndjson is what journald/`journalctl -o cat` expect.
const usePrettyLogs = Boolean(process.stdout.isTTY) || process.env.LOG_PRETTY === '1';
const fastify = Fastify({
  logger: {
    level: process.env.LOG_LEVEL || 'info',
    transport: usePrettyLogs
      ? {
          target: 'pino-pretty',
          options: {
            translateTime: 'HH:MM:ss Z',
            ignore: 'pid,hostname',
          },
        }
      : undefined,
  },
  // Allow large payloads for session transcript uploads (200MB)
  bodyLimit: 500 * 1024 * 1024,
});

// Register env plugin FIRST to validate and load configuration
await fastify.register(envPlugin);


// Create postgres connection using validated config.
//
// `max` MUST exceed the number of scheduled tasks that can overlap.
// `withAdvisoryLock` (core/locks.ts) reserves a pool connection for the WHOLE
// duration of a task, because a session-scoped advisory lock has to acquire and
// release on the same connection. So N concurrent tasks hold N connections
// before doing any work, and each task body then needs a further connection of
// its own.
//
// At postgres.js's default max of 10 and ten schedulable tasks, that deadlocks
// the entire server: every connection is held by a lock-holder, every task body
// blocks waiting for a connection its own lock-holder is occupying, no task ever
// returns, and no lock is ever released. Observed live — `/api/health` kept
// answering while every database-backed route hung forever, twice.
const sql = postgres(fastify.config.DATABASE_URL, {
  max: Number(process.env.DATABASE_POOL_MAX ?? 30),
});

// Decorate Fastify instance
fastify.decorate('sql', sql);
fastify.decorate('scheduler', createScheduler(fastify));

// Register all API routes under /api prefix
await fastify.register(
  async (api) => {
    // Health check endpoint
    api.get('/health', async () => {
      return { status: 'ok', timestamp: new Date().toISOString() };
    });

    // Scheduler endpoints
    api.get('/scheduler/tasks', async () => {
      return fastify.scheduler.list();
    });

    api.post<{ Params: { name: string } }>(
      '/scheduler/tasks/:name',
      async (request, reply) => {
        try {
          await fastify.scheduler.trigger(request.params.name);
          return { status: 'triggered', task: request.params.name };
        } catch (error) {
          reply.status(404);
          return { error: (error as Error).message };
        }
      }
    );

    // Ledger module — registered FIRST so its fastify.ledger decorator is
    // available to the notify dispatcher + google email executor below, both of
    // which write direct ledger rows at execution time.
    if (fastify.config.ENABLE_LEDGER) {
      api.log.info('Ledger module enabled');
      await api.register(ledgerPlugin, {
        migrationsDir: join(__dirname, '../../../packages/ledger/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        ledgerConfig: {
          extraRules: parseLedgerExtraRules(fastify.config.LEDGER_EXTRA_RULES, fastify.log),
          ...(fastify.config.LEDGER_RULES_VERSION_SUFFIX
            ? { rulesVersionSuffix: fastify.config.LEDGER_RULES_VERSION_SUFFIX }
            : {}),
          deriveCron: fastify.config.LEDGER_DERIVE_CRON,
          batchSize: fastify.config.LEDGER_DERIVE_BATCH_SIZE,
          disableDerivation:
            fastify.config.DISABLE_SYNCS || fastify.config.LEDGER_DISABLE_DERIVE,
        },
      });
    } else {
      api.log.info('Ledger module disabled');
    }

    // Notify module — registered before the sessions + google pipelines so its
    // fastify.notify / fastify.heartbeats decorators are available to them.
    if (fastify.config.ENABLE_NOTIFY) {
      api.log.info('Notify module enabled');
      await api.register(notifyPlugin, {
        migrationsDir: join(__dirname, '../../../packages/notify/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        notifyConfig: {
          pushoverToken: fastify.config.PUSHOVER_TOKEN,
          pushoverUser: fastify.config.PUSHOVER_USER,
          agentRepoPath: resolveAgentRepoPath(fastify),
          coverageLedgers: parseCoverageLedgers(
            fastify.config.NOTIFY_COVERAGE_LEDGERS,
            fastify.log,
          ),
          diskCheckPath: fastify.config.NOTIFY_DISK_PATH,
          diskMinFreeBytes: fastify.config.NOTIFY_DISK_MIN_FREE_GB * 1024 ** 3,
          diskMinFreePct: fastify.config.NOTIFY_DISK_MIN_FREE_PCT / 100,
          stalenessCron: fastify.config.NOTIFY_STALENESS_CRON,
          digestFlushCron: fastify.config.NOTIFY_DIGEST_FLUSH_CRON,
          disableStalenessCheck: fastify.config.NOTIFY_DISABLE_STALENESS,
        },
      });
    } else {
      api.log.info('Notify module disabled');
    }

    // Approvals module — registered after notify (it dispatches through
    // fastify.notify) and before the invoker, which raises the budget gate.
    if (fastify.config.ENABLE_APPROVALS) {
      api.log.info('Approvals module enabled');
      await api.register(approvalsPlugin, {
        migrationsDir: join(__dirname, '../../../packages/approvals/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        approvalsConfig: {
          defaultExpiryMs: fastify.config.APPROVAL_EXPIRY_MS,
          ...(fastify.config.APPROVAL_EXPIRE_CRON
            ? { expireCron: fastify.config.APPROVAL_EXPIRE_CRON }
            : {}),
          ...(fastify.config.PAGES_BASE_URL ? { baseUrl: fastify.config.PAGES_BASE_URL } : {}),
        },
      });
    } else {
      api.log.info('Approvals module disabled');
    }

    // Invoker module — the single choke point for metered model calls. MUST
    // register before every module that takes a model, since they read
    // fastify.invoker at registration and skip constructing their services
    // when it is absent or disabled.
    api.log.info('Invoker module enabled');
    await api.register(invokerPlugin, {
      migrationsDir: join(__dirname, '../../../packages/invoker/migrations'),
      disableMigrations: fastify.config.DISABLE_MIGRATIONS,
      invokerConfig: {
        ...(fastify.config.ANTHROPIC_API_KEY
          ? { anthropicApiKey: fastify.config.ANTHROPIC_API_KEY }
          : {}),
        tierModels: resolveTierOverrides(fastify),
        ...(parsePriceMap(fastify.config.MODEL_PRICES, fastify.log)
          ? { prices: parsePriceMap(fastify.config.MODEL_PRICES, fastify.log) }
          : {}),
        killSwitch: fastify.config.MODEL_KILL_SWITCH,
        ...(fastify.config.MODEL_DAILY_BUDGET_USD !== undefined
          ? { dailyBudgetUsd: fastify.config.MODEL_DAILY_BUDGET_USD }
          : {}),
        ...(fastify.config.MODEL_DAILY_BUDGET_TOKENS !== undefined
          ? { dailyBudgetTokens: fastify.config.MODEL_DAILY_BUDGET_TOKENS }
          : {}),
        ...(parseNumberMap(fastify.config.MODEL_TASK_BUDGETS_USD, 'MODEL_TASK_BUDGETS_USD', fastify.log)
          ? {
              taskBudgetsUsd: parseNumberMap(
                fastify.config.MODEL_TASK_BUDGETS_USD,
                'MODEL_TASK_BUDGETS_USD',
                fastify.log,
              ),
            }
          : {}),
        maxAttempts: fastify.config.MODEL_MAX_ATTEMPTS,
        retryBaseMs: fastify.config.MODEL_RETRY_BASE_MS,
        ...(fastify.config.MODEL_TIMEOUT_MS !== undefined
          ? { timeoutMs: fastify.config.MODEL_TIMEOUT_MS }
          : {}),
      },
    });

    // Session-spawn module — registered after notify (needs fastify.notify for
    // takeover-link dispatch) and BEFORE kitchen so its fastify.sessionSpawner
    // decorator is available to the kitchen plan-session route. Disabled (no
    // decorator) when SESSION_SPAWN_CMD is unset → the route 503s.
    if (fastify.config.ENABLE_SESSION_SPAWN) {
      api.log.info('Session-spawn module enabled');
      await api.register(sessionSpawnPlugin, {
        command: parseSpawnCommand(fastify.config.SESSION_SPAWN_CMD, fastify.log),
        timeoutMs: fastify.config.SESSION_SPAWN_TIMEOUT_MS,
        model: fastify.config.SESSION_SPAWN_MODEL,
      });
    } else {
      api.log.info('Session-spawn module disabled');
    }

    // Register plugins conditionally based on environment
    if (fastify.config.ENABLE_SESSIONS) {
      api.log.info('Sessions module enabled');
      await api.register(sessionsPlugin, {
        migrationsDir: join(__dirname, '../../../packages/sessions/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        sessionsConfig: {
          machineId: fastify.config.SESSIONS_MACHINE_ID,
          originalClaudeDir: fastify.config.SESSIONS_ORIGINAL_CLAUDE_DIR,
          minFileSize: fastify.config.SESSIONS_MIN_FILE_SIZE,
          chunkMaxBytes: fastify.config.SESSIONS_CHUNK_MAX_BYTES,
          ingestBudgetBytes: fastify.config.SESSIONS_INGEST_BUDGET_BYTES,
          outlineConcurrency: fastify.config.OUTLINE_CONCURRENCY,
          disableTimelineBackfill:
            fastify.config.DISABLE_SYNCS ||
            fastify.config.SESSIONS_DISABLE_TIMELINE_BACKFILL,
          timelineBackfillBudgetBytes: fastify.config.SESSIONS_TIMELINE_BACKFILL_BUDGET_BYTES,
          timelineBackfillCron: fastify.config.SESSIONS_TIMELINE_BACKFILL_CRON,
          disablePromptBackfill:
            fastify.config.DISABLE_SYNCS ||
            fastify.config.SESSIONS_DISABLE_PROMPT_BACKFILL,
          ownerTz: fastify.config.SESSIONS_OWNER_TZ,
          automatedPromptPatterns: fastify.config.SESSIONS_AUTOMATED_PROMPT_PATTERNS,
          disableLocalIngest:
            fastify.config.DISABLE_SYNCS ||
            fastify.config.SESSIONS_DISABLE_LOCAL_INGEST,
          disableGenerateOutlines:
            fastify.config.DISABLE_SYNCS ||
            fastify.config.SESSIONS_DISABLE_GENERATE_OUTLINES,
          disableClassification:
            fastify.config.DISABLE_SYNCS ||
            fastify.config.SESSIONS_DISABLE_CLASSIFICATION,
          classificationConcurrency: fastify.config.SESSIONS_CLASSIFICATION_CONCURRENCY,
          classificationMinDelta: fastify.config.SESSIONS_CLASSIFICATION_MIN_DELTA,
          classificationLookback: fastify.config.SESSIONS_CLASSIFICATION_LOOKBACK,
          classificationCron: fastify.config.SESSIONS_CLASSIFICATION_CRON,
          synthesisCron: fastify.config.SESSIONS_SYNTHESIS_CRON,
          synthesisModel: fastify.config.SESSIONS_SYNTHESIS_MODEL,
          outlineWindowThresholdMessages: fastify.config.SESSIONS_OUTLINE_WINDOW_THRESHOLD_MESSAGES,
          outlineWindowThresholdBytes: fastify.config.SESSIONS_OUTLINE_WINDOW_THRESHOLD_BYTES,
          outlineWindowMaxMessages: fastify.config.SESSIONS_OUTLINE_WINDOW_MAX_MESSAGES,
          outlineWindowMaxBytes: fastify.config.SESSIONS_OUTLINE_WINDOW_MAX_BYTES,
          outlineWindowMaxSpanMs: fastify.config.SESSIONS_OUTLINE_WINDOW_MAX_SPAN_MS,
          outlineWindowSweepCap: fastify.config.SESSIONS_OUTLINE_WINDOW_SWEEP_CAP,
          outlineWindowMaxAttempts: fastify.config.SESSIONS_OUTLINE_WINDOW_MAX_ATTEMPTS,
          outlineRollupFanin: fastify.config.SESSIONS_OUTLINE_ROLLUP_FANIN,
          ignoreContentMarkers: [
            ...DEFAULT_SESSION_IGNORE_MARKERS,
            ...(fastify.config.SESSIONS_IGNORE_MARKERS
              ? fastify.config.SESSIONS_IGNORE_MARKERS.split('\n')
                  .map((m) => m.trim())
                  .filter(Boolean)
              : []),
          ],
        },
      });
    } else {
      api.log.info('Sessions module disabled');
    }

    if (fastify.config.ENABLE_GOOGLE) {
      if (
        !fastify.config.GOOGLE_CLIENT_ID ||
        !fastify.config.GOOGLE_CLIENT_SECRET
      ) {
        api.log.warn(
          'Google module enabled but GOOGLE_CLIENT_ID/SECRET not set - skipping'
        );
      } else {
        api.log.info('Google module enabled');
        await api.register(googlePlugin, {
          migrationsDir: join(__dirname, '../../../packages/google/migrations'),
          disableMigrations: fastify.config.DISABLE_MIGRATIONS,
          googleConfig: {
            clientId: fastify.config.GOOGLE_CLIENT_ID,
            clientSecret: fastify.config.GOOGLE_CLIENT_SECRET,
            redirectUri: fastify.config.GOOGLE_REDIRECT_URI,
            triageConcurrency: fastify.config.TRIAGE_CONCURRENCY,
            disableEmailSync:
              fastify.config.DISABLE_SYNCS ||
              fastify.config.GOOGLE_DISABLE_EMAIL_SYNC,
            disableEmailTriage:
              fastify.config.DISABLE_SYNCS ||
              fastify.config.GOOGLE_DISABLE_EMAIL_TRIAGE,
            disableEmailActions:
              fastify.config.DISABLE_SYNCS ||
              fastify.config.GOOGLE_DISABLE_EMAIL_ACTIONS,
            disableEmailAlerts: fastify.config.GOOGLE_DISABLE_EMAIL_ALERTS,
            teamDomains: fastify.config.GOOGLE_TEAM_DOMAINS.split(',')
              .map((d) => d.trim())
              .filter(Boolean),
            triageSeedFile: fastify.config.GOOGLE_TRIAGE_SEED_FILE,
            urgencyTimeZone: fastify.config.GOOGLE_URGENCY_TZ,
            urgencyQuietStartHour: fastify.config.GOOGLE_URGENCY_QUIET_START,
            urgencyQuietEndHour: fastify.config.GOOGLE_URGENCY_QUIET_END,
            contactsFile: fastify.config.GOOGLE_CONTACTS_FILE,
            contactsBin: fastify.config.GOOGLE_CONTACTS_BIN,
            contactsArgs: fastify.config.GOOGLE_CONTACTS_ARGS.split(' ')
              .map((a) => a.trim())
              .filter(Boolean),
            opportunityPromptFile: fastify.config.GOOGLE_OPPORTUNITY_PROMPT_FILE,
            emailDigestCron: fastify.config.GOOGLE_EMAIL_DIGEST_CRON,
            spamQuarantineDigestCron: fastify.config.GOOGLE_SPAM_QUARANTINE_CRON,
            emailDigestPageUrl: fastify.config.GOOGLE_DIGEST_PAGE_URL,
            // Unsubscribe automation rides the same DISABLE_SYNCS master
            // switch as the rest of the outbound side.
            unsubscribeEnabled:
              !fastify.config.DISABLE_SYNCS && fastify.config.GOOGLE_UNSUBSCRIBE_ENABLED,
            unsubscribeCron: fastify.config.GOOGLE_UNSUBSCRIBE_CRON,
            unsubscribeReviewCron: fastify.config.GOOGLE_UNSUBSCRIBE_REVIEW_CRON,
            unsubscribeMaxPerRun: fastify.config.GOOGLE_UNSUBSCRIBE_MAX_PER_RUN,
            unsubscribeRateWindowMinutes:
              fastify.config.GOOGLE_UNSUBSCRIBE_RATE_WINDOW_MINUTES,
            unsubscribeRateMaxPerDomain:
              fastify.config.GOOGLE_UNSUBSCRIBE_RATE_MAX_PER_DOMAIN,
            unsubscribeBrowserEnabled: fastify.config.GOOGLE_UNSUBSCRIBE_BROWSER_ENABLED,
            unsubscribeBrowserBin: fastify.config.GOOGLE_UNSUBSCRIBE_BROWSER_BIN,
            unsubscribeBrowserTimeoutMs:
              fastify.config.GOOGLE_UNSUBSCRIBE_BROWSER_TIMEOUT_MS,
            unsubscribeProofDir: fastify.config.GOOGLE_UNSUBSCRIBE_PROOF_DIR,
          },
        });
      }
    } else {
      api.log.info('Google module disabled');
    }

    // Kitchen module — registered BEFORE capture so its fastify.kitchenEvents
    // resolver decorator is available to compose the capture module's
    // kitchen_event executor below (the two packages never import each other).
    if (fastify.config.ENABLE_KITCHEN) {
      api.log.info('Kitchen module enabled');
      await api.register(kitchenPlugin, {
        migrationsDir: join(__dirname, '../../../packages/kitchen/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        kitchenConfig: {
          estimationModel: fastify.config.KITCHEN_ESTIMATION_MODEL,
          receiptModel: fastify.config.KITCHEN_RECEIPT_MODEL,
          planSessionModel: fastify.config.KITCHEN_PLAN_SESSION_MODEL,
          concurrency: fastify.config.KITCHEN_CONCURRENCY,
          disableEstimation:
            fastify.config.DISABLE_SYNCS || fastify.config.KITCHEN_DISABLE_ESTIMATION,
          maxPhotoBytes: fastify.config.KITCHEN_MAX_PHOTO_BYTES,
          maxPhotos: fastify.config.KITCHEN_MAX_PHOTOS,
          mealBankRepoPath: fastify.config.KITCHEN_MEALBANK_REPO_PATH,
          mealBankSheet: fastify.config.KITCHEN_MEALBANK_SHEET,
          tdeeBase: fastify.config.KITCHEN_TDEE_BASE,
          dailyTargets: fastify.config.KITCHEN_DAILY_TARGETS,
          ownerTz: fastify.config.KITCHEN_OWNER_TZ,
          dayStartHour: fastify.config.KITCHEN_DAY_START_HOUR,
          stravaClientId: fastify.config.KITCHEN_STRAVA_CLIENT_ID,
          stravaClientSecret: fastify.config.KITCHEN_STRAVA_CLIENT_SECRET,
          stravaRefreshToken: fastify.config.KITCHEN_STRAVA_REFRESH_TOKEN,
          stravaSyncMinutes: fastify.config.KITCHEN_STRAVA_SYNC_MINUTES,
          disableStravaSync: fastify.config.DISABLE_SYNCS,
        },
      });
    } else {
      api.log.info('Kitchen module disabled');
    }

    // Training module — the weekly adaptive training loop. Registered AFTER
    // kitchen so its activity-history seam is available to compose (kitchen
    // owns the Strava OAuth row, and there can be only one refresh-token
    // rotator per instance), and BEFORE briefing so `training.week_plans`
    // exists by the time the briefing's source reads it.
    if (fastify.config.ENABLE_TRAINING) {
      api.log.info('Training module enabled');
      await api.register(trainingPlugin, {
        migrationsDir: join(__dirname, '../../../packages/training/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        trainingConfig: {
          timeZone: fastify.config.TRAINING_TIMEZONE ?? fastify.config.BRIEFING_TIMEZONE,
          goalContext: fastify.config.TRAINING_GOAL_CONTEXT,
          activityWindowDays: fastify.config.TRAINING_ACTIVITY_WINDOW_DAYS,
          weatherApiKey: fastify.config.TRAINING_WEATHER_API_KEY,
          weatherLocationKey: fastify.config.TRAINING_WEATHER_LOCATION_KEY,
          weatherBaseUrl: fastify.config.TRAINING_WEATHER_BASE_URL,
          weatherDays: fastify.config.TRAINING_WEATHER_DAYS,
          gwsAxiBin: fastify.config.BRIEFING_GWS_AXI_BIN,
          calendarAccount: fastify.config.BRIEFING_CALENDAR_ACCOUNT,
          plannerModel: fastify.config.TRAINING_PLANNER_MODEL,
          planCron: fastify.config.TRAINING_PLAN_CRON,
          reconcileCron: fastify.config.TRAINING_RECONCILE_CRON,
          staleAfter: fastify.config.TRAINING_STALE_AFTER,
          disablePlanning:
            fastify.config.DISABLE_SYNCS || fastify.config.TRAINING_DISABLE_PLANNING,
          // Activity-history seam: the read-only provider decorated by the
          // kitchen module (registered above). Absent → the week is planned
          // without recent activity, and the synthesis is told so.
          activityHistoryProvider: api.kitchenActivityHistory,
        },
      });
    } else {
      api.log.info('Training module disabled');
    }

    if (fastify.config.ENABLE_CAPTURE) {
      api.log.info('Capture module enabled');
      await api.register(capturePlugin, {
        migrationsDir: join(__dirname, '../../../packages/capture/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        captureConfig: {
          classifierModel: fastify.config.CAPTURE_CLASSIFIER_MODEL,
          concurrency: fastify.config.CAPTURE_CONCURRENCY,
          disableClassification:
            fastify.config.DISABLE_SYNCS ||
            fastify.config.CAPTURE_DISABLE_CLASSIFICATION,
          tanaMcpUrl: fastify.config.TANA_MCP_URL,
          tanaMcpToken: fastify.config.TANA_MCP_TOKEN,
          tanaWorkspaceId: fastify.config.TANA_WORKSPACE_ID,
          attachmentsBucket: fastify.config.CAPTURE_ATTACHMENTS_BUCKET,
          // Ambient kitchen-remark seam: the resolver decorated by the kitchen
          // module (registered above). Absent → kitchen_event captures park.
          kitchenEventResolver: api.kitchenEvents
            ? (remark: string) =>
                api.kitchenEvents!.resolve(remark).then((r) => ({
                  matched: r.matched,
                  itemUlid: r.item?.ulid,
                  eventType: r.event?.type,
                }))
            : undefined,
        },
      });
    } else {
      api.log.info('Capture module disabled');
    }

    // Pages module — publish + collect interactive HTML pages. Registered
    // after notify (needs fastify.notify for the response-notify dispatch).
    // Only the /api/pages/* API surface is under this prefix; the public
    // serving routes (GET /pages, GET /pages/:slug, GET /pages/_helper.js)
    // are registered separately below, outside /api.
    if (fastify.config.ENABLE_PAGES) {
      api.log.info('Pages module enabled');
      await api.register(pagesPlugin, {
        migrationsDir: join(__dirname, '../../../packages/pages/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        pagesConfig: {
          baseUrl: fastify.config.PAGES_BASE_URL,
          // Worksheet cook-mode seam: the sink decorated by the kitchen module
          // (registered above). Absent → a cook-mode worksheet submission
          // reports `unavailable` instead of pretending it was logged.
          worksheetCookSink: api.kitchenCookMode,
        },
      });
    } else {
      api.log.info('Pages module disabled');
    }

    // Finance module — personal ledger mirror + monthly review batch. MUST
    // register after pages (it publishes the review through fastify.pages),
    // after notify (the "review ready" ping + its coverage heartbeat), and
    // after the invoker (the categorize/annotate assist).
    //
    // PERSONAL DOMAIN: this module holds the owner's own financial credentials
    // and has no write path to any shared or team surface. Off by default —
    // an instance opts in by configuring a source.
    if (fastify.config.ENABLE_FINANCE) {
      api.log.info('Finance module enabled');
      await api.register(financePlugin, {
        migrationsDir: join(__dirname, '../../../packages/finance/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        financeConfig: {
          sourceMode: fastify.config.FINANCE_SOURCE_MODE,
          apiBaseUrl: fastify.config.FINANCE_API_BASE_URL,
          apiEmail: fastify.config.FINANCE_API_EMAIL,
          apiPassword: fastify.config.FINANCE_API_PASSWORD,
          apiTotpSecret: fastify.config.FINANCE_API_TOTP_SECRET,
          apiToken: fastify.config.FINANCE_API_TOKEN,
          sourceCommand: parseArgvArray(
            fastify.config.FINANCE_SOURCE_CMD,
            'FINANCE_SOURCE_CMD',
            fastify.log,
          ),
          sourceCommandTimeoutMs: fastify.config.FINANCE_SOURCE_CMD_TIMEOUT_MS,
          timeZone: fastify.config.FINANCE_TIMEZONE,
          currency: fastify.config.FINANCE_CURRENCY,
          reviewCron: fastify.config.FINANCE_REVIEW_CRON,
          disableReview:
            fastify.config.DISABLE_SYNCS || fastify.config.FINANCE_DISABLE_REVIEW,
          coverageThreshold: fastify.config.FINANCE_COVERAGE_THRESHOLD,
          assistModel: fastify.config.FINANCE_ASSIST_MODEL,
          assistLimit: fastify.config.FINANCE_ASSIST_LIMIT,
          disableAssist: fastify.config.FINANCE_DISABLE_ASSIST,
          tanaMcpUrl: fastify.config.TANA_MCP_URL,
          tanaMcpToken: fastify.config.TANA_MCP_TOKEN,
          tanaWorkspaceId:
            fastify.config.FINANCE_TANA_WORKSPACE_ID ?? fastify.config.TANA_WORKSPACE_ID,
        },
      });
    } else {
      api.log.info('Finance module disabled');
    }

    // Slack urgency module — read-only listener over the owner's Slack; interrupts
    // (via the notify dispatcher, registered above) only for what can't wait.
    // Reads AS the owner via a user token, so it's independent of the chat bot.
    if (fastify.config.ENABLE_SLACK_URGENCY) {
      if (
        !fastify.config.SLACK_URGENCY_USER_TOKEN ||
        !fastify.config.SLACK_OWNER_USER_ID
      ) {
        api.log.warn(
          'Slack urgency enabled but SLACK_URGENCY_USER_TOKEN / SLACK_OWNER_USER_ID not set - skipping'
        );
      } else {
        api.log.info('Slack urgency module enabled');
        await api.register(slackUrgencyPlugin, {
          schema: 'slack_urgency',
          migrationsDir: join(__dirname, '../../../packages/slack-urgency/migrations'),
          disableMigrations: fastify.config.DISABLE_MIGRATIONS,
          slackUrgencyConfig: {
            userToken: fastify.config.SLACK_URGENCY_USER_TOKEN,
            ownerId: fastify.config.SLACK_OWNER_USER_ID,
            roster: fastify.config.SLACK_URGENCY_ROSTER,
            watchChannels: fastify.config.SLACK_URGENCY_WATCH_CHANNELS
              ? fastify.config.SLACK_URGENCY_WATCH_CHANNELS.split(',')
                  .map((c) => c.trim())
                  .filter(Boolean)
              : [],
            model: fastify.config.SLACK_URGENCY_MODEL,
            timeZone: fastify.config.SLACK_URGENCY_TZ,
            quietStartHour: fastify.config.SLACK_URGENCY_QUIET_START,
            quietEndHour: fastify.config.SLACK_URGENCY_QUIET_END,
            cooldownMinutes: fastify.config.SLACK_URGENCY_COOLDOWN_MIN,
            historyLimit: fastify.config.SLACK_URGENCY_HISTORY_LIMIT,
            pollCron: fastify.config.SLACK_URGENCY_POLL_CRON,
            cycleIntervalMs: fastify.config.SLACK_URGENCY_POLL_INTERVAL_MS,
            disablePolling:
              fastify.config.DISABLE_SYNCS || fastify.config.SLACK_URGENCY_DISABLE_POLL,
          },
        });
      }
    } else {
      api.log.info('Slack urgency module disabled');
    }

    // Location module — the owner's own devices report their positions and
    // can be asked for a fresh one. MUST register before trackers, which reads
    // fastify.location at registration. Always registered: with no service
    // account key file it stores positions and asks nothing.
    await api.register(locationPlugin, {
      migrationsDir: join(__dirname, '../../../packages/location/migrations'),
      disableMigrations: fastify.config.DISABLE_MIGRATIONS,
      locationConfig: {
        fcmServiceAccountFile: fastify.config.LOCATION_FCM_SERVICE_ACCOUNT_FILE,
        requestSeconds: fastify.config.LOCATION_REQUEST_SECONDS,
      },
    });

    // Trackers module — Bluetooth tracker location log with stale / left-zone
    // alerts. Registered after notify (alerts go through fastify.notify and the
    // poll beats fastify.heartbeats) and after location (its devices join the
    // with-owner test). Always registered: with no vendor credentials it keeps
    // its read routes and schedules nothing.
    await api.register(trackersPlugin, {
      migrationsDir: join(__dirname, '../../../packages/trackers/migrations'),
      disableMigrations: fastify.config.DISABLE_MIGRATIONS,
      trackersConfig: {
        tileEmail: fastify.config.TRACKERS_TILE_EMAIL,
        tilePassword: fastify.config.TRACKERS_TILE_PASSWORD,
        pollMinutes: fastify.config.TRACKERS_POLL_MINUTES,
        historyHours: fastify.config.TRACKERS_HISTORY_HOURS,
        rulesFile: fastify.config.TRACKERS_RULES_FILE,
        disableSync: fastify.config.DISABLE_SYNCS || fastify.config.TRACKERS_DISABLE_SYNC,
        mapTileUrl: fastify.config.TRACKERS_MAP_TILE_URL,
        mapTileAttribution: fastify.config.TRACKERS_MAP_TILE_ATTRIBUTION,
      },
    });

    // Briefing module — daily briefing into Tana + join-required meeting alerts.
    // Registered after notify (needs fastify.notify / fastify.heartbeats) and
    // reuses the capture module's TANA_* config as the render target unless
    // overridden with a BRIEFING_TANA_WORKSPACE_ID.
    if (fastify.config.ENABLE_BRIEFING) {
      api.log.info('Briefing module enabled');
      await api.register(briefingPlugin, {
        migrationsDir: join(__dirname, '../../../packages/briefing/migrations'),
        disableMigrations: fastify.config.DISABLE_MIGRATIONS,
        briefingConfig: {
          classifierModel: fastify.config.CAPTURE_CLASSIFIER_MODEL,
          timeZone: fastify.config.BRIEFING_TIMEZONE,
          gwsAxiBin: fastify.config.BRIEFING_GWS_AXI_BIN,
          // BRIEFING_HQ_AXI_BIN is a deprecated alias, honored only when the
          // generic var is unset so existing deployments keep working.
          commitmentsBin:
            fastify.config.BRIEFING_COMMITMENTS_BIN ?? fastify.config.BRIEFING_HQ_AXI_BIN,
          commitmentsArgs: fastify.config.BRIEFING_COMMITMENTS_ARGS.split(' ')
            .map((a) => a.trim())
            .filter(Boolean),
          calendarAccount: fastify.config.BRIEFING_CALENDAR_ACCOUNT,
          tanaMcpUrl: fastify.config.TANA_MCP_URL,
          tanaMcpToken: fastify.config.TANA_MCP_TOKEN,
          tanaWorkspaceId:
            fastify.config.BRIEFING_TANA_WORKSPACE_ID ?? fastify.config.TANA_WORKSPACE_ID,
          pageBaseUrl: fastify.config.BRIEFING_PAGE_BASE_URL,
          briefingCron: fastify.config.BRIEFING_CRON,
          alertCron: fastify.config.BRIEFING_ALERT_CRON,
          alertWindowMinutes: fastify.config.BRIEFING_ALERT_WINDOW_MINUTES,
          disableBriefing: fastify.config.DISABLE_SYNCS || fastify.config.BRIEFING_DISABLE,
          disableAlerts: fastify.config.DISABLE_SYNCS || fastify.config.BRIEFING_DISABLE_ALERTS,
          // Per-meeting briefings (preps on the virtuous cycle)
          disableMeetingBriefings:
            fastify.config.DISABLE_SYNCS || !fastify.config.ENABLE_MEETING_BRIEFINGS,
          meetingPrepModel: fastify.config.MEETING_PREP_MODEL,
          meetingContextBin: fastify.config.MEETING_CONTEXT_BIN,
          meetingContextArgs: fastify.config.MEETING_CONTEXT_ARGS.split(' ')
            .map((a) => a.trim())
            .filter(Boolean),
          meetingCron: fastify.config.MEETING_CRON,
          meetingRefreshAheadHours: fastify.config.MEETING_REFRESH_AHEAD_HOURS,
          // Stock-aware suggestion seam: the merged sheet+pushed+promoted
          // recipe view decorated by the kitchen module (registered above).
          // Absent → the briefing source falls back to DB-persisted recipes.
          kitchenRecipesProvider: api.kitchenRecipes
            ? () =>
                api.kitchenRecipes!.listAll().then((recipes) =>
                  recipes.map((r) => ({
                    name: r.name,
                    component_labels: r.components.map((c) => c.label),
                  }))
                )
            : undefined,
        },
      });
    } else {
      api.log.info('Briefing module disabled');
    }

    // Screen module — POST /api/screen, an isolated check of an outgoing draft
    // against a policy (specs/modules/screen.md). One metered call per request
    // through the invoker (registered above), behind a shared bearer token:
    // unset token ⇒ the route does not exist.
    if (fastify.config.SCREEN_API_TOKEN) {
      if (!api.invoker) {
        api.log.warn('Screen: SCREEN_API_TOKEN set but the invoker is absent - skipping');
      } else {
        api.log.info('Screen module enabled');
        await api.register(registerScreenRoutes, {
          invoker: api.invoker,
          token: fastify.config.SCREEN_API_TOKEN,
        });
      }
    } else {
      api.log.info('Screen module disabled (SCREEN_API_TOKEN unset)');
    }

    // Chat module is registered outside /api prefix (uses Socket Mode, not webhooks)
  },
  { prefix: '/api' }
);

// Chat module (Socket Mode — manages its own WebSocket connection)
if (fastify.config.ENABLE_CHAT) {
  if (
    !fastify.config.SLACK_BOT_TOKEN ||
    !fastify.config.SLACK_APP_TOKEN ||
    !fastify.config.SLACK_SIGNING_SECRET ||
    !fastify.config.SLACK_OWNER_USER_ID ||
    !fastify.config.AGENT_REPO_PATH
  ) {
    fastify.log.warn(
      'Chat module enabled but missing required config (SLACK_BOT_TOKEN, SLACK_APP_TOKEN, SLACK_SIGNING_SECRET, SLACK_OWNER_USER_ID, AGENT_REPO_PATH) - skipping'
    );
  } else {
    fastify.log.info('Chat module enabled');
    const handoffCommand = parseArgvArray(
      fastify.config.CHAT_HANDOFF_COMMAND,
      'CHAT_HANDOFF_COMMAND',
      fastify.log,
    );
    await fastify.register(chatPlugin, {
      migrationsDir: join(__dirname, '../../../packages/chat/migrations'),
      disableMigrations: fastify.config.DISABLE_MIGRATIONS,
      chatConfig: {
        slackBotToken: fastify.config.SLACK_BOT_TOKEN,
        slackAppToken: fastify.config.SLACK_APP_TOKEN,
        slackSigningSecret: fastify.config.SLACK_SIGNING_SECRET,
        ownerSlackUserId: fastify.config.SLACK_OWNER_USER_ID,
        agentRepoPath: fastify.config.AGENT_REPO_PATH!,
        botUsername: fastify.config.BOT_USERNAME,
        claudeOauthToken: fastify.config.CLAUDE_CODE_OAUTH_TOKEN,
        contextCommands: parseContextCommands(
          fastify.config.CHAT_CONTEXT_COMMANDS,
          fastify.log,
        ),
        maxTurns: fastify.config.CHAT_MAX_TURNS,
        ...(handoffCommand
          ? {
              handoff: {
                command: handoffCommand,
                events: parseHandoffEvents(fastify.config.CHAT_HANDOFF_EVENTS, (kind) =>
                  fastify.log.warn(`CHAT_HANDOFF_EVENTS: unknown event kind "${kind}" — ignoring it`),
                ),
                authors: parseHandoffAuthors(fastify.config.CHAT_HANDOFF_AUTHORS, (value) =>
                  fastify.log.warn(`CHAT_HANDOFF_AUTHORS: unknown value "${value}" — using "owner"`),
                ),
                timeoutMs: fastify.config.CHAT_HANDOFF_TIMEOUT_MS,
              },
            }
          : {}),
      },
    });
  }
} else {
  fastify.log.info('Chat module disabled');
}

// Public share routes — bypass Caddy basic-auth via /share/* path pattern
await fastify.register(registerPublicShareRoutes, { reader: new TranscriptReader(fastify.sql) });

// Pages public serving surface — GET /pages, /pages/:slug, /pages/_helper.js.
// Same auth posture as the rest of the app (Tailscale-reachable only, no
// bypass); registered outside /api since these serve HTML, not JSON.
if (fastify.config.ENABLE_PAGES) {
  await fastify.register(registerPagesPublicRoutes, { baseUrl: fastify.config.PAGES_BASE_URL });
}

// Serve admin frontend static files
await fastify.register(fastifyStatic, {
  root: join(__dirname, '../../admin/dist'),
  prefix: '/',
});

// Unmatched routes (specs/behaviors/http-not-found.md). The SPA shell answers
// browser NAVIGATIONS to client-side routes and nothing else: an unmatched API
// path, any non-GET/HEAD verb, and any JSON-preferring client each get a real
// 404. Serving the HTML shell with a 200 to, say, `DELETE /kitchen/recipes/<id>`
// tells an API client a write succeeded that never happened.
fastify.setNotFoundHandler((request, reply) => {
  if (resolveUnmatched({ method: request.method, url: request.url, accept: request.headers.accept }) === 'json-404') {
    return reply.status(404).send({ error: 'Not found' });
  }
  return reply.sendFile('index.html');
});

// Graceful shutdown
const shutdown = async () => {
  fastify.log.info('Shutting down...');
  fastify.scheduler.stop();
  await fastify.close(); // stops Bolt (via onClose hook) before closing DB
  await sql.end();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Start server
const start = async () => {
  try {
    await fastify.listen({
      port: fastify.config.PORT,
      host: fastify.config.HOST,
    });
    fastify.log.info(
      `Server listening on http://${fastify.config.HOST}:${fastify.config.PORT}`
    );
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
