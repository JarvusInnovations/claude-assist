import fp from 'fastify-plugin';
import fastifyEnv from '@fastify/env';
import type { FastifyInstance } from 'fastify';

/**
 * JSON Schema for environment variable validation
 * All env vars must be defined here with types, defaults, and validation
 */
export const envSchema = {
  type: 'object',
  required: ['DATABASE_URL'],
  properties: {
    // Server
    PORT: { type: 'number', default: 2529 },
    HOST: { type: 'string', default: '0.0.0.0' },
    NODE_ENV: {
      type: 'string',
      enum: ['development', 'production', 'test'],
      default: 'development',
    },
    LOG_LEVEL: {
      type: 'string',
      enum: ['fatal', 'error', 'warn', 'info', 'debug', 'trace'],
      default: 'info',
    },

    // Database
    DATABASE_URL: { type: 'string' },
    DISABLE_MIGRATIONS: { type: 'boolean', default: false },

    // Module enablement
    ENABLE_SESSIONS: { type: 'boolean', default: true },
    ENABLE_GOOGLE: { type: 'boolean', default: true },

    // Master sync disable (overrides all individual sync disable flags)
    DISABLE_SYNCS: { type: 'boolean', default: false },

    // Sessions module
    // Label for the machine this server ingests local sessions from. Defaults
    // to 'localhost', which names the deployment rather than the machine —
    // set it to the box's actual name so the UI shows an identity. Renaming is
    // safe: the local machine row is matched on its is_localhost flag, so its
    // history follows the new label.
    SESSIONS_MACHINE_ID: { type: 'string' },
    SESSIONS_ORIGINAL_CLAUDE_DIR: { type: 'string' },
    SESSIONS_MIN_FILE_SIZE: { type: 'number', default: 500 },
    // Chunked, incremental transcript ingest (specs/behaviors/
    // session-transcript-storage.md). Replaces the retired
    // SESSIONS_MAX_FILE_SIZE skip: no transcript is skipped for size — a
    // larger one just catches up over more cycles, bounded by the budget.
    SESSIONS_CHUNK_MAX_BYTES: { type: 'number', default: 8388608 }, // 8 MiB
    SESSIONS_INGEST_BUDGET_BYTES: { type: 'number', default: 67108864 }, // 64 MiB
    // Context timeline backfill (specs/behaviors/session-context-window.md's
    // "Timeline" section) — resumable sweep deriving readings/compactions for
    // sessions ingested before this feature existed. Smaller budget than
    // ingest: a lower-priority sweep of historical content, not the
    // live-ingest hot path.
    SESSIONS_DISABLE_TIMELINE_BACKFILL: { type: 'boolean', default: false },
    SESSIONS_TIMELINE_BACKFILL_BUDGET_BYTES: { type: 'number', default: 16777216 }, // 16 MiB
    SESSIONS_TIMELINE_BACKFILL_CRON: { type: 'string' },
    // Engagement (specs/behaviors/session-engagement.md). The prompt backfill
    // derives prompt events for sessions ingested before they existed.
    SESSIONS_DISABLE_PROMPT_BACKFILL: { type: 'boolean', default: false },
    // Owner's IANA timezone: the local-day fallback for GET /sessions/engagement
    // when a request passes no tz. No default — never the host's zone.
    SESSIONS_OWNER_TZ: { type: 'string' },
    // Newline-separated regular expressions; a prompt whose leading text
    // matches one is automated, not human. No defaults — which scheduled
    // commands and bridged-message wrappers are automation is instance data.
    SESSIONS_AUTOMATED_PROMPT_PATTERNS: { type: 'string' },
    SESSIONS_DISABLE_LOCAL_INGEST: { type: 'boolean', default: false },
    SESSIONS_DISABLE_GENERATE_OUTLINES: { type: 'boolean', default: false },
    // Newline-separated prompt substrings; sessions containing any are
    // suppressed from ingest. No defaults — which local automation is noise is
    // instance data (packages/sessions/src/ignore.ts).
    SESSIONS_IGNORE_MARKERS: { type: 'string' },
    // Classification pipeline (self-improvement loop)
    SESSIONS_DISABLE_CLASSIFICATION: { type: 'boolean', default: false },
    SESSIONS_CLASSIFICATION_CONCURRENCY: { type: 'number', default: 3 },
    SESSIONS_CLASSIFICATION_MIN_DELTA: { type: 'number', default: 6 },
    SESSIONS_CLASSIFICATION_LOOKBACK: { type: 'string', default: '3 days' },
    SESSIONS_CLASSIFICATION_CRON: { type: 'string' },
    SESSIONS_SYNTHESIS_CRON: { type: 'string' },
    // Pin a model for weekly synthesis, overriding the `synthesize` tier.
    // Unset — the normal case — lets MODEL_TIER_SYNTHESIZE / the built-in tier
    // map decide, so a model swap is one edit instead of one per call site.
    SESSIONS_SYNTHESIS_MODEL: { type: 'string' },
    // Windowed outlines (specs/behaviors/session-outlines.md): thresholds
    // deciding whether a session is windowed, and window sizing/throttling.
    // Grouped together here — a sibling migration (transcript-chunked-ingest)
    // adds its own env vars nearby; keep these appended as one block so a
    // merge conflict there resolves mechanically.
    SESSIONS_OUTLINE_WINDOW_THRESHOLD_MESSAGES: { type: 'number', default: 400 },
    SESSIONS_OUTLINE_WINDOW_THRESHOLD_BYTES: { type: 'number', default: 2_000_000 },
    SESSIONS_OUTLINE_WINDOW_MAX_MESSAGES: { type: 'number', default: 200 },
    SESSIONS_OUTLINE_WINDOW_MAX_BYTES: { type: 'number', default: 500_000 },
    SESSIONS_OUTLINE_WINDOW_MAX_SPAN_MS: { type: 'number', default: 21_600_000 }, // 6 hours
    SESSIONS_OUTLINE_WINDOW_SWEEP_CAP: { type: 'number', default: 20 },
    SESSIONS_OUTLINE_WINDOW_MAX_ATTEMPTS: { type: 'number', default: 5 },
    // Rollups (specs/behaviors/session-outlines.md's "Rollups" section): the
    // fan-in that bounds the compose call's input for any session length.
    SESSIONS_OUTLINE_ROLLUP_FANIN: { type: 'number', default: 40 },

    // The one metered credential. Read by the invoker module and nothing else:
    // every module that needs a model reaches it through `fastify.invoker`, so
    // spend has a single accounted-for path (specs/modules/invoker.md).
    ANTHROPIC_API_KEY: { type: 'string' },
    OUTLINE_CONCURRENCY: { type: 'number', default: 5 },

    // --- Invoker: the single choke point for metered model calls ---
    // Tier overrides. A call site names a tier describing its work; these are
    // the only place a model id is configured (specs/modules/invoker.md).
    MODEL_TIER_CLASSIFY: { type: 'string' },
    MODEL_TIER_EXTRACT: { type: 'string' },
    MODEL_TIER_VISION: { type: 'string' },
    MODEL_TIER_SYNTHESIZE: { type: 'string' },
    // Stop all metered invocation while leaving the host healthy. Per-feature
    // disable flags answer "turn this pipeline off"; this answers "stop
    // spending, now, everywhere."
    MODEL_KILL_SWITCH: { type: 'boolean', default: false },
    // Rolling-daily ceilings. A breach raises one human approval per window
    // and fails calls transiently; it does not silently stop the instance.
    MODEL_DAILY_BUDGET_USD: { type: 'number' },
    MODEL_DAILY_BUDGET_TOKENS: { type: 'number' },
    // JSON object of per-task dollar ceilings, e.g. {"google.triage": 2.5}.
    MODEL_TASK_BUDGETS_USD: { type: 'string' },
    // JSON object of price overrides, USD per million tokens, keyed by model:
    // {"claude-haiku-4-5": {"input": 1, "output": 5}}.
    MODEL_PRICES: { type: 'string' },
    MODEL_MAX_ATTEMPTS: { type: 'number', default: 3 },
    MODEL_RETRY_BASE_MS: { type: 'number', default: 500 },
    MODEL_TIMEOUT_MS: { type: 'number' },

    // --- Approvals: human gates that never block a worker ---
    ENABLE_APPROVALS: { type: 'boolean', default: true },
    APPROVAL_EXPIRY_MS: { type: 'number', default: 86400000 },
    APPROVAL_EXPIRE_CRON: { type: 'string' },
    TRIAGE_CONCURRENCY: { type: 'number', default: 5 },

    // Google OAuth
    GOOGLE_CLIENT_ID: { type: 'string' },
    GOOGLE_CLIENT_SECRET: { type: 'string' },
    GOOGLE_REDIRECT_URI: {
      type: 'string',
      default: 'http://localhost:2529/google/auth/callback',
    },
    GOOGLE_DISABLE_EMAIL_SYNC: { type: 'boolean', default: false },
    GOOGLE_DISABLE_EMAIL_TRIAGE: { type: 'boolean', default: false },
    // Deterministic action layer (executor + digests + urgent alerts)
    GOOGLE_DISABLE_EMAIL_ACTIONS: { type: 'boolean', default: false },
    GOOGLE_DISABLE_EMAIL_ALERTS: { type: 'boolean', default: false },
    // Comma-separated team domains treated as whitelisted for the alert bar.
    // Empty by default — set to your own domain(s) on the deploy, e.g.
    // GOOGLE_TEAM_DOMAINS=example.com,example.org
    GOOGLE_TEAM_DOMAINS: { type: 'string', default: '' },
    // Optional path to a JSON seed file ({ rules: [...], topics: [...] }) used to
    // bootstrap deterministic triage rules + topics of interest at first boot.
    // When unset, a few generic example rules are seeded instead.
    GOOGLE_TRIAGE_SEED_FILE: { type: 'string' },
    // Two-tier urgency quiet hours (owner TZ). INTERRUPTs raised inside the
    // window are HELD and shown in the morning briefing; emergencies pierce.
    // No default: where the owner sleeps is instance data. Unset ⇒ UTC.
    GOOGLE_URGENCY_TZ: { type: 'string' },
    GOOGLE_URGENCY_QUIET_START: { type: 'number', default: 22 },
    GOOGLE_URGENCY_QUIET_END: { type: 'number', default: 7 },
    // Individual client contacts (get standing in the ATTENTION bar). Point at a
    // newline-delimited file of addresses, or a CLI that prints them to stdout.
    GOOGLE_CONTACTS_FILE: { type: 'string' },
    GOOGLE_CONTACTS_BIN: { type: 'string' },
    GOOGLE_CONTACTS_ARGS: { type: 'string', default: '' },
    // Owner-maintained interest spec for solicitation-class (RFP/RFQ) mail.
    // Unset = opportunity path off. Instance data; contents never enter the repo.
    GOOGLE_OPPORTUNITY_PROMPT_FILE: { type: 'string' },
    GOOGLE_EMAIL_DIGEST_CRON: { type: 'string', default: '0 12 * * *' },
    GOOGLE_SPAM_QUARANTINE_CRON: { type: 'string', default: '0 13 * * 1' },
    // Absolute URL of the interactive digest page — carried in the daily digest
    // Pushover notice's button slot (e.g. https://assist.example.com/digest).
    GOOGLE_DIGEST_PAGE_URL: { type: 'string' },
    // Tiered unsubscribe automation. OFF by default — it acts irreversibly on
    // list memberships, and the queue it drains is fed only by the owner's
    // explicit "queue unsubscribe" tap on the digest page.
    GOOGLE_UNSUBSCRIBE_ENABLED: { type: 'boolean', default: false },
    GOOGLE_UNSUBSCRIBE_CRON: { type: 'string', default: '17 * * * *' },
    GOOGLE_UNSUBSCRIBE_REVIEW_CRON: { type: 'string', default: '0 14 * * 1' },
    GOOGLE_UNSUBSCRIBE_MAX_PER_RUN: { type: 'number', default: 10 },
    // Per-sender-domain rate limit: at most N executed actions per window.
    GOOGLE_UNSUBSCRIBE_RATE_WINDOW_MINUTES: { type: 'number', default: 60 },
    GOOGLE_UNSUBSCRIBE_RATE_MAX_PER_DOMAIN: { type: 'number', default: 3 },
    // Tier 2 (browser-driven forms) needs a reachable browser-automation
    // bridge; without it, tier-2 senders route to the weekly review queue.
    GOOGLE_UNSUBSCRIBE_BROWSER_ENABLED: { type: 'boolean', default: false },
    GOOGLE_UNSUBSCRIBE_BROWSER_BIN: { type: 'string' },
    GOOGLE_UNSUBSCRIBE_BROWSER_TIMEOUT_MS: { type: 'number', default: 60000 },
    GOOGLE_UNSUBSCRIBE_PROOF_DIR: {
      type: 'string',
      default: '/tmp/claude-assist-unsubscribe',
    },

    // Capture module
    ENABLE_CAPTURE: { type: 'boolean', default: true },
    CAPTURE_DISABLE_CLASSIFICATION: { type: 'boolean', default: false },
    CAPTURE_CONCURRENCY: { type: 'number', default: 3 },
    CAPTURE_CLASSIFIER_MODEL: { type: 'string' },
    TANA_MCP_URL: { type: 'string', default: 'http://127.0.0.1:8262/mcp' },
    TANA_MCP_TOKEN: { type: 'string' },
    TANA_WORKSPACE_ID: { type: 'string' },
    // Object-store bucket for capture attachments. Unset → attachments
    // disabled (sign endpoint 503s). Credentials via Google Application
    // Default Credentials (GOOGLE_APPLICATION_CREDENTIALS or ambient identity).
    CAPTURE_ATTACHMENTS_BUCKET: { type: 'string' },

    // Kitchen module (consumption journal — entries, estimation, recipes)
    ENABLE_KITCHEN: { type: 'boolean', default: true },
    KITCHEN_DISABLE_ESTIMATION: { type: 'boolean', default: false },
    KITCHEN_CONCURRENCY: { type: 'number', default: 3 },
    // Per-call-site model pins. Unset — the normal case — routes each call to
    // its tier: estimation and label panels to `vision`, the mechanical
    // receipt-line extraction to `extract`.
    KITCHEN_ESTIMATION_MODEL: { type: 'string' },
    KITCHEN_RECEIPT_MODEL: { type: 'string' },
    // Model for the spawned interactive meal-planning session — an INTERACTIVE
    // HUMAN session under subscription auth, unrelated to the metered models
    // above. Unset ⇒ the instance-wide SESSION_SPAWN_MODEL applies.
    KITCHEN_PLAN_SESSION_MODEL: { type: 'string' },
    KITCHEN_MAX_PHOTO_BYTES: { type: 'number', default: 10_485_760 },
    KITCHEN_MAX_PHOTOS: { type: 'number', default: 6 },
    // Meal-bank gitsheet read (both optional — unset degrades to recents-only reselect).
    KITCHEN_MEALBANK_REPO_PATH: { type: 'string' },
    KITCHEN_MEALBANK_SHEET: { type: 'string' },
    // Owner's non-exercise daily expenditure (kcal) for the net-energy line
    // (§ Expenditure & net energy). Optional — unset omits the net line.
    KITCHEN_TDEE_BASE: { type: 'number' },
    // Owner-set per-nutrient daily reference lines (§ Daily targets) — JSON
    // mapping panel fields to exactly one of {"max": N} / {"min": N}.
    // Optional — unset omits the summary's targets block; malformed fails
    // boot loudly at kitchen plugin init.
    KITCHEN_DAILY_TARGETS: { type: 'string' },
    // Owner's IANA timezone (§ Timezone & local-day bucketing) — the one source
    // of truth for every local-day boundary the module computes. Optional —
    // unset falls back to UTC (stated in affected output); a present-but-invalid
    // zone fails boot loudly at kitchen plugin init.
    KITCHEN_OWNER_TZ: { type: 'string' },
    KITCHEN_DAY_START_HOUR: { type: 'string' },
    // Strava activity sync (§ Strava activity sync) — all three credentials
    // present ⇒ the scheduled sync runs; any absent ⇒ entirely off. The
    // refresh token is a first-boot seed only (kitchen.strava_oauth is
    // authoritative once it exists).
    KITCHEN_STRAVA_CLIENT_ID: { type: 'string' },
    KITCHEN_STRAVA_CLIENT_SECRET: { type: 'string' },
    KITCHEN_STRAVA_REFRESH_TOKEN: { type: 'string' },
    // Sync cadence in minutes (default 30). Kept a string so the kitchen
    // plugin can validate boot-loudly (malformed ⇒ startup failure).
    KITCHEN_STRAVA_SYNC_MINUTES: { type: 'string' },

    // Training module (weekly adaptive training loop)
    ENABLE_TRAINING: { type: 'boolean', default: true },
    // Skip weekly generation; reads + approval reconciliation still run.
    TRAINING_DISABLE_PLANNING: { type: 'boolean', default: false },
    // Timezone the plan week and the weekly cron are evaluated in. No default:
    // unset means a UTC week, which is correct and obviously not what anyone
    // who meant a local week wanted.
    TRAINING_TIMEZONE: { type: 'string' },
    // What the owner is training for, in free text (a race, a maintenance
    // block, a return-from-injury ramp). Instance data — the toolkit ships no
    // default and encodes no goal of its own.
    TRAINING_GOAL_CONTEXT: { type: 'string' },
    // Trailing activity window fed to the synthesis, in days.
    TRAINING_ACTIVITY_WINDOW_DAYS: { type: 'number', default: 42 },
    // Forecast provider credentials. BOTH present ⇒ the week is planned with a
    // forecast; either absent ⇒ planned without one, stated in the prompt.
    TRAINING_WEATHER_API_KEY: { type: 'string' },
    TRAINING_WEATHER_LOCATION_KEY: { type: 'string' },
    TRAINING_WEATHER_BASE_URL: { type: 'string' },
    // Forecast horizon the account is entitled to (1 | 5 | 10 | 15).
    TRAINING_WEATHER_DAYS: { type: 'number', default: 5 },
    // Pin a model for the weekly synthesis, overriding the `synthesize` tier.
    TRAINING_PLANNER_MODEL: { type: 'string' },
    // Weekly generation cron, evaluated in TRAINING_TIMEZONE (default Sun 07:00).
    TRAINING_PLAN_CRON: { type: 'string' },
    // Approval-reconciliation cadence (default every 10 minutes).
    TRAINING_RECONCILE_CRON: { type: 'string' },
    // Coverage-ledger staleness threshold; a skipped week pages past this.
    TRAINING_STALE_AFTER: { type: 'string', default: '9 days' },

    // Pages module (publish + collect interactive HTML pages)
    ENABLE_PAGES: { type: 'boolean', default: true },
    // Override for links in publish responses + notify dispatch (default:
    // derived from the request's forwarded-proto/host headers).
    PAGES_BASE_URL: { type: 'string' },

    // --- Finance module (personal ledger + monthly review batch) ---
    // PERSONAL DOMAIN. Every credential below belongs to the instance owner as
    // a private individual, and nothing this module reads ever reaches a shared
    // or team surface. Cadence is a monthly batch — there is no daily ritual.
    ENABLE_FINANCE: { type: 'boolean', default: false },
    // Where transactions come from: `api` (the provider's own unofficial HTTP
    // API) or `command` (an operator-supplied exporter — the seam for a
    // headless browser session). See packages/finance/RUNBOOK.md.
    FINANCE_SOURCE_MODE: { type: 'string', enum: ['api', 'command'], default: 'api' },
    // NO DEFAULT, deliberately: which host serves an unofficial API is instance
    // data, and a plausible-looking default would send the owner's credentials
    // somewhere they never chose.
    FINANCE_API_BASE_URL: { type: 'string' },
    FINANCE_API_EMAIL: { type: 'string' },
    FINANCE_API_PASSWORD: { type: 'string' },
    // Base32 TOTP secret, for an account with MFA. Absent + MFA required ⇒ the
    // login fails loudly rather than half-succeeding.
    FINANCE_API_TOTP_SECRET: { type: 'string' },
    // A session token minted by hand instead. Present ⇒ no credentials are ever
    // sent by this host.
    FINANCE_API_TOKEN: { type: 'string' },
    // Screen module (specs/modules/screen.md): the shared bearer token every
    // POST /api/screen must carry. Unset ⇒ the screen route is not registered.
    SCREEN_API_TOKEN: { type: 'string' },
    // Exporter argv as a JSON array, for FINANCE_SOURCE_MODE=command.
    FINANCE_SOURCE_CMD: { type: 'string' },
    FINANCE_SOURCE_CMD_TIMEOUT_MS: { type: 'number', default: 180000 },
    // Owner's IANA zone. Unset ⇒ UTC, which on the 1st of a month can put the
    // batch on the wrong side of a period boundary.
    FINANCE_TIMEZONE: { type: 'string' },
    FINANCE_CURRENCY: { type: 'string', default: 'USD' },
    // Cron in FINANCE_TIMEZONE; default 09:00 on the 3rd (not the 1st — the
    // provider's own sync lags the month boundary).
    FINANCE_REVIEW_CRON: { type: 'string', default: '0 9 3 * *' },
    FINANCE_DISABLE_REVIEW: { type: 'boolean', default: false },
    // Postgres interval. A month plus slack, so a skipped month pages and a
    // batch that merely runs late does not.
    FINANCE_COVERAGE_THRESHOLD: { type: 'string', default: '40 days' },
    // Pin a model for the categorize/annotate assist, overriding the `classify`
    // tier. Unset — the normal case — lets the tier map decide.
    FINANCE_ASSIST_MODEL: { type: 'string' },
    FINANCE_ASSIST_LIMIT: { type: 'number', default: 60 },
    FINANCE_DISABLE_ASSIST: { type: 'boolean', default: false },
    // Tana workspace the review's day-node link lands in. Unset ⇒ no Tana link
    // (the page is still published). Reuses the shared TANA_MCP_* credentials.
    FINANCE_TANA_WORKSPACE_ID: { type: 'string' },

    // --- Trackers module (Bluetooth tracker location log + alerts) ---
    // specs/modules/trackers.md. Vendor account: both, or the provider is off
    // and the module registers its read routes and schedules nothing.
    TRACKERS_TILE_EMAIL: { type: 'string' },
    TRACKERS_TILE_PASSWORD: { type: 'string' },
    TRACKERS_POLL_MINUTES: { type: 'number', minimum: 1, default: 5 },
    // How often to fill gaps in the log from the vendor's history (hours); 0 is off.
    TRACKERS_HISTORY_HOURS: { type: 'number', minimum: 0, default: 6 },
    // Path to the instance's rules file (zones, watched trackers). Lives outside
    // the repo. Unset ⇒ poll and store, raise nothing.
    TRACKERS_RULES_FILE: { type: 'string' },
    // Keep the routes, stop the poll.
    TRACKERS_DISABLE_SYNC: { type: 'boolean', default: false },
    // Street tile server for the admin Trackers map ({z}/{x}/{y} template) and
    // its attribution. Unset ⇒ OpenStreetMap's standard tile server.
    TRACKERS_MAP_TILE_URL: { type: 'string' },
    TRACKERS_MAP_TILE_ATTRIBUTION: { type: 'string' },

    // --- Location module (the owner's devices report their own positions) ---
    // specs/modules/location.md. Path to the service account key file the fcm
    // requester signs with. Unset ⇒ devices register and report, nothing is asked.
    LOCATION_FCM_SERVICE_ACCOUNT_FILE: { type: 'string' },
    // How long a location request stays pending, and the push message's TTL
    // (1 to 600 seconds).
    LOCATION_REQUEST_SECONDS: { type: 'number', minimum: 1, maximum: 600, default: 60 },

    // Briefing module (daily briefing + join-required meeting alerts)
    ENABLE_BRIEFING: { type: 'boolean', default: true },
    BRIEFING_DISABLE: { type: 'boolean', default: false },
    BRIEFING_DISABLE_ALERTS: { type: 'boolean', default: false },
    // Timezone for "today" + the morning cron. No default: set it to the
    // owner's IANA zone, or the briefing lands on a UTC day at a UTC hour.
    BRIEFING_TIMEZONE: { type: 'string' },
    // Cron in BRIEFING_TIMEZONE; default 06:30 local.
    BRIEFING_CRON: { type: 'string', default: '30 6 * * *' },
    // Alert evaluation cadence (server local / UTC). Every minute: 1-minute
    // video leads have a ~150s firing window (start-grace included) and must
    // never fall between scans.
    BRIEFING_ALERT_CRON: { type: 'string', default: '* * * * *' },
    BRIEFING_ALERT_WINDOW_MINUTES: { type: 'number', default: 60 },
    // CLI binaries (shelled out CLI-as-library); default to PATH.
    BRIEFING_GWS_AXI_BIN: { type: 'string', default: 'gws-axi' },
    // Optional pluggable "open commitments" source: any CLI that emits the
    // documented TOON commitments table (see sources/commitments.ts). When
    // unset, the briefing simply omits the commitments section.
    BRIEFING_COMMITMENTS_BIN: { type: 'string' },
    // Space-separated args passed to the commitments CLI (default 'commitment list').
    BRIEFING_COMMITMENTS_ARGS: { type: 'string', default: 'commitment list' },
    // DEPRECATED alias for BRIEFING_COMMITMENTS_BIN. Read only when the new var
    // is unset, so existing deployments keep working; remove after they migrate.
    BRIEFING_HQ_AXI_BIN: { type: 'string' },
    BRIEFING_CALENDAR_ACCOUNT: { type: 'string' },
    // Tana render target (reuses the capture module's TANA_* if unset — wired in server.ts).
    BRIEFING_TANA_WORKSPACE_ID: { type: 'string' },
    // Links out to richer claude-assist pages (e.g. https://assist.example.com).
    BRIEFING_PAGE_BASE_URL: { type: 'string' },

    // Per-meeting briefings (preps on the virtuous cycle)
    ENABLE_MEETING_BRIEFINGS: { type: 'boolean', default: true },
    // Pin a model for the prep composer, overriding the `synthesize` tier.
    MEETING_PREP_MODEL: { type: 'string' },
    // Optional pluggable prior-occurrence context CLI (transcripts/HQ timelines/
    // Slack). Receives occurrence metadata as JSON on stdin + --series-key/
    // --occurrence-key args; prints context text on stdout. Unset → omitted.
    MEETING_CONTEXT_BIN: { type: 'string' },
    // Space-separated args passed to the context CLI before the derived flags.
    MEETING_CONTEXT_ARGS: { type: 'string', default: '' },
    // Cron for the meeting-cycle pass (server local / UTC); default every 30 min.
    MEETING_CRON: { type: 'string', default: '*/30 * * * *' },
    // Refresh occurrences starting within this many hours (the ~24h trigger).
    MEETING_REFRESH_AHEAD_HOURS: { type: 'number', default: 26 },

    // Chat module
    ENABLE_CHAT: { type: 'boolean', default: false },
    SLACK_BOT_TOKEN: { type: 'string' },
    SLACK_APP_TOKEN: { type: 'string' },
    SLACK_SIGNING_SECRET: { type: 'string' },
    SLACK_OWNER_USER_ID: { type: 'string' },
    AGENT_REPO_PATH: { type: 'string' },
    BOT_USERNAME: { type: 'string' },
    CLAUDE_CODE_OAUTH_TOKEN: { type: 'string' },
    // Live per-turn context commands — JSON array whose elements are each a
    // command string or an argv array of strings, run in AGENT_REPO_PATH on
    // every chat turn (UserPromptSubmit hook). Which commands is instance data.
    CHAT_CONTEXT_COMMANDS: { type: 'string' },
    CHAT_MAX_TURNS: { type: 'number' },
    // Event hand-off (specs/modules/chat.md § Event hand-off): a JSON argv
    // array run once per non-DM Slack event with the event as JSON on stdin.
    CHAT_HANDOFF_COMMAND: { type: 'string' },
    // Comma-separated kinds: app_mention, message, reaction_added (default all).
    CHAT_HANDOFF_EVENTS: { type: 'string' },
    // owner (default) | any
    CHAT_HANDOFF_AUTHORS: { type: 'string' },
    CHAT_HANDOFF_TIMEOUT_MS: { type: 'number', default: 10000 },

    // Notify module (notification dispatcher + heartbeat registry)
    ENABLE_NOTIFY: { type: 'boolean', default: true },
    // Pushover — the sole notification channel (interrupt + notice + batched
    // digest flush). Values live in the pushover MCP config. The former Slack DM
    // digest channel was retired; notify no longer reads any SLACK_* var.
    PUSHOVER_TOKEN: { type: 'string' },
    PUSHOVER_USER: { type: 'string' },
    // Absolute path to the owner's agent repo clone (for manual
    // coverage-ledger files). Defaults to AGENT_REPO_PATH when unset.
    NOTIFY_AGENT_REPO_PATH: { type: 'string' },
    // Deprecated alias for NOTIFY_AGENT_REPO_PATH — still honored (with a
    // startup warning) so existing deploys keep working until their env is
    // updated. Remove once no deploy sets it.
    NOTIFY_HARI_REPO_PATH: { type: 'string' },
    // External coverage ledgers to watch — JSON array of
    // {"name": "...", "threshold": "<pg interval>", "path": "<repo-relative>"}.
    // Which ledgers exist is instance data; none are registered when unset.
    NOTIFY_COVERAGE_LEDGERS: { type: 'string' },
    // Host disk health.
    NOTIFY_DISK_PATH: { type: 'string', default: '/' },
    NOTIFY_DISK_MIN_FREE_GB: { type: 'number', default: 20 },
    NOTIFY_DISK_MIN_FREE_PCT: { type: 'number', default: 8 },
    NOTIFY_DISABLE_STALENESS: { type: 'boolean', default: false },
    NOTIFY_STALENESS_CRON: { type: 'string' },
    NOTIFY_DIGEST_FLUSH_CRON: { type: 'string' },

    // Session-spawn module (warm an interactive session, ping the phone with a
    // takeover link — the app-initiated gather-and-ping "spawn" half).
    ENABLE_SESSION_SPAWN: { type: 'boolean', default: true },
    // The spawn command as a JSON argv array of strings (same convention as
    // CHAT_CONTEXT_COMMANDS). Given a preload prompt (appended as a temp-file
    // path in the final argv slot), the command warms an RC session and prints
    // a takeover URL to stdout. Unset ⇒ spawning disabled (callers 503). Which
    // command + its working directory + auth are instance data, never in-repo.
    SESSION_SPAWN_CMD: { type: 'string' },
    // Wall-clock bound per spawn (ms); a slow/hung command fails loud.
    SESSION_SPAWN_TIMEOUT_MS: { type: 'number', default: 120_000 },
    // Model every spawned interactive session runs on — an alias (tracks the
    // latest in that tier) or a pinned model name. Explicit by default so a warm
    // session never inherits whichever model the owner last selected
    // interactively; a caller may override it per spawn.
    SESSION_SPAWN_MODEL: { type: 'string', default: 'opus' },

    // Ledger module (derived audit ledger + direct-write surface)
    ENABLE_LEDGER: { type: 'boolean', default: true },
    // Cron for the incremental derivation pass (default every 15 minutes).
    LEDGER_DERIVE_CRON: { type: 'string', default: '*/15 * * * *' },
    // Tool calls scanned + classified per derivation batch.
    LEDGER_DERIVE_BATCH_SIZE: { type: 'number', default: 1000 },
    // Disable the scheduled derivation (direct writes + queries still work).
    LEDGER_DISABLE_DERIVE: { type: 'boolean', default: false },
    // Extraction rules for THIS instance's own CLIs, as a JSON array appended
    // after the built-in set — the seam that keeps one operator's tool roster
    // out of a public toolkit. See EXAMPLE_EXTRA_RULES in packages/ledger.
    LEDGER_EXTRA_RULES: { type: 'string' },
    // Bump after changing LEDGER_EXTRA_RULES to re-derive the whole corpus
    // under the new ruleset; leave unset to classify only new calls.
    LEDGER_RULES_VERSION_SUFFIX: { type: 'string' },

    // Slack urgency module (read-only urgency listener over the owner's Slack)
    ENABLE_SLACK_URGENCY: { type: 'boolean', default: false },
    // User token (xoxp-…) — reads AS the owner (same token slack-axi stores).
    SLACK_URGENCY_USER_TOKEN: { type: 'string' },
    // Team roster: CSV/newline `U0123=Julia Stone` pairs. Owner id reuses SLACK_OWNER_USER_ID.
    SLACK_URGENCY_ROSTER: { type: 'string' },
    // CSV of channel ids to watch beyond DMs.
    SLACK_URGENCY_WATCH_CHANNELS: { type: 'string' },
    // Pin a model for the residue pass, overriding the `classify` tier.
    SLACK_URGENCY_MODEL: { type: 'string' },
    // Owner's IANA zone for the quiet-hours window. Unset ⇒ UTC.
    SLACK_URGENCY_TZ: { type: 'string' },
    SLACK_URGENCY_QUIET_START: { type: 'number', default: 22 },
    SLACK_URGENCY_QUIET_END: { type: 'number', default: 7 },
    SLACK_URGENCY_COOLDOWN_MIN: { type: 'number', default: 30 },
    SLACK_URGENCY_HISTORY_LIMIT: { type: 'number', default: 50 },
    SLACK_URGENCY_POLL_CRON: { type: 'string' },
    // Full-sweep target across every DM + watch channel; history calls are
    // staggered evenly across this window (not fired all at once) to stay
    // well under Slack's history rate limits. Default: 5 minutes.
    SLACK_URGENCY_POLL_INTERVAL_MS: { type: 'number', default: 300_000 },
    SLACK_URGENCY_DISABLE_POLL: { type: 'boolean', default: false },
  },
} as const;

/**
 * TypeScript module augmentation for type-safe config access
 */
declare module 'fastify' {
  interface FastifyInstance {
    config: {
      // Server
      PORT: number;
      HOST: string;
      NODE_ENV: 'development' | 'production' | 'test';
      LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

      // Database
      DATABASE_URL: string;
      DISABLE_MIGRATIONS: boolean;

      // Module enablement
      ENABLE_SESSIONS: boolean;
      ENABLE_GOOGLE: boolean;

      // Master sync disable
      DISABLE_SYNCS: boolean;

      // Sessions module
      SESSIONS_MACHINE_ID?: string;
      SESSIONS_ORIGINAL_CLAUDE_DIR?: string;
      SESSIONS_MIN_FILE_SIZE: number;
      SESSIONS_CHUNK_MAX_BYTES: number;
      SESSIONS_INGEST_BUDGET_BYTES: number;
      SESSIONS_DISABLE_TIMELINE_BACKFILL: boolean;
      SESSIONS_TIMELINE_BACKFILL_BUDGET_BYTES: number;
      SESSIONS_TIMELINE_BACKFILL_CRON?: string;
      SESSIONS_DISABLE_PROMPT_BACKFILL: boolean;
      SESSIONS_OWNER_TZ?: string;
      SESSIONS_AUTOMATED_PROMPT_PATTERNS?: string;
      SESSIONS_DISABLE_LOCAL_INGEST: boolean;
      SESSIONS_DISABLE_GENERATE_OUTLINES: boolean;
      SESSIONS_IGNORE_MARKERS?: string;
      SESSIONS_DISABLE_CLASSIFICATION: boolean;
      SESSIONS_CLASSIFICATION_CONCURRENCY: number;
      SESSIONS_CLASSIFICATION_MIN_DELTA: number;
      SESSIONS_CLASSIFICATION_LOOKBACK: string;
      SESSIONS_CLASSIFICATION_CRON?: string;
      SESSIONS_SYNTHESIS_CRON?: string;
      SESSIONS_SYNTHESIS_MODEL?: string;
      SESSIONS_OUTLINE_WINDOW_THRESHOLD_MESSAGES: number;
      SESSIONS_OUTLINE_WINDOW_THRESHOLD_BYTES: number;
      SESSIONS_OUTLINE_WINDOW_MAX_MESSAGES: number;
      SESSIONS_OUTLINE_WINDOW_MAX_BYTES: number;
      SESSIONS_OUTLINE_WINDOW_MAX_SPAN_MS: number;
      SESSIONS_OUTLINE_WINDOW_SWEEP_CAP: number;
      SESSIONS_OUTLINE_WINDOW_MAX_ATTEMPTS: number;
      SESSIONS_OUTLINE_ROLLUP_FANIN: number;

      // AI Features
      ANTHROPIC_API_KEY?: string;
      OUTLINE_CONCURRENCY: number;
      MODEL_TIER_CLASSIFY?: string;
      MODEL_TIER_EXTRACT?: string;
      MODEL_TIER_VISION?: string;
      MODEL_TIER_SYNTHESIZE?: string;
      MODEL_KILL_SWITCH: boolean;
      MODEL_DAILY_BUDGET_USD?: number;
      MODEL_DAILY_BUDGET_TOKENS?: number;
      MODEL_TASK_BUDGETS_USD?: string;
      MODEL_PRICES?: string;
      MODEL_MAX_ATTEMPTS: number;
      MODEL_RETRY_BASE_MS: number;
      MODEL_TIMEOUT_MS?: number;
      ENABLE_APPROVALS: boolean;
      APPROVAL_EXPIRY_MS: number;
      APPROVAL_EXPIRE_CRON?: string;
      TRIAGE_CONCURRENCY: number;

      // Google OAuth
      GOOGLE_CLIENT_ID?: string;
      GOOGLE_CLIENT_SECRET?: string;
      GOOGLE_REDIRECT_URI: string;
      GOOGLE_DISABLE_EMAIL_SYNC: boolean;
      GOOGLE_DISABLE_EMAIL_TRIAGE: boolean;
      GOOGLE_DISABLE_EMAIL_ACTIONS: boolean;
      GOOGLE_DISABLE_EMAIL_ALERTS: boolean;
      GOOGLE_TEAM_DOMAINS: string;
      GOOGLE_TRIAGE_SEED_FILE?: string;
      GOOGLE_URGENCY_TZ?: string;
      GOOGLE_URGENCY_QUIET_START: number;
      GOOGLE_URGENCY_QUIET_END: number;
      GOOGLE_CONTACTS_FILE?: string;
      GOOGLE_CONTACTS_BIN?: string;
      GOOGLE_CONTACTS_ARGS: string;
      GOOGLE_OPPORTUNITY_PROMPT_FILE?: string;
      GOOGLE_EMAIL_DIGEST_CRON: string;
      GOOGLE_SPAM_QUARANTINE_CRON: string;
      GOOGLE_DIGEST_PAGE_URL?: string;
      GOOGLE_UNSUBSCRIBE_ENABLED: boolean;
      GOOGLE_UNSUBSCRIBE_CRON: string;
      GOOGLE_UNSUBSCRIBE_REVIEW_CRON: string;
      GOOGLE_UNSUBSCRIBE_MAX_PER_RUN: number;
      GOOGLE_UNSUBSCRIBE_RATE_WINDOW_MINUTES: number;
      GOOGLE_UNSUBSCRIBE_RATE_MAX_PER_DOMAIN: number;
      GOOGLE_UNSUBSCRIBE_BROWSER_ENABLED: boolean;
      GOOGLE_UNSUBSCRIBE_BROWSER_BIN?: string;
      GOOGLE_UNSUBSCRIBE_BROWSER_TIMEOUT_MS: number;
      GOOGLE_UNSUBSCRIBE_PROOF_DIR: string;

      // Capture module
      ENABLE_CAPTURE: boolean;
      CAPTURE_DISABLE_CLASSIFICATION: boolean;
      CAPTURE_CONCURRENCY: number;
      CAPTURE_CLASSIFIER_MODEL?: string;
      TANA_MCP_URL: string;
      TANA_MCP_TOKEN?: string;
      TANA_WORKSPACE_ID?: string;
      CAPTURE_ATTACHMENTS_BUCKET?: string;

      // Kitchen module
      ENABLE_KITCHEN: boolean;
      KITCHEN_DISABLE_ESTIMATION: boolean;
      KITCHEN_CONCURRENCY: number;
      KITCHEN_ESTIMATION_MODEL?: string;
      KITCHEN_RECEIPT_MODEL?: string;
      KITCHEN_PLAN_SESSION_MODEL?: string;
      KITCHEN_MAX_PHOTO_BYTES: number;
      KITCHEN_MAX_PHOTOS: number;
      KITCHEN_MEALBANK_REPO_PATH?: string;
      KITCHEN_MEALBANK_SHEET?: string;
      KITCHEN_TDEE_BASE?: number;
      KITCHEN_DAILY_TARGETS?: string;
      KITCHEN_OWNER_TZ?: string;
      KITCHEN_DAY_START_HOUR?: string;
      KITCHEN_STRAVA_CLIENT_ID?: string;
      KITCHEN_STRAVA_CLIENT_SECRET?: string;
      KITCHEN_STRAVA_REFRESH_TOKEN?: string;
      KITCHEN_STRAVA_SYNC_MINUTES?: string;

      // Training module
      ENABLE_TRAINING: boolean;
      TRAINING_DISABLE_PLANNING: boolean;
      TRAINING_TIMEZONE?: string;
      TRAINING_GOAL_CONTEXT?: string;
      TRAINING_ACTIVITY_WINDOW_DAYS: number;
      TRAINING_WEATHER_API_KEY?: string;
      TRAINING_WEATHER_LOCATION_KEY?: string;
      TRAINING_WEATHER_BASE_URL?: string;
      TRAINING_WEATHER_DAYS: number;
      TRAINING_PLANNER_MODEL?: string;
      TRAINING_PLAN_CRON?: string;
      TRAINING_RECONCILE_CRON?: string;
      TRAINING_STALE_AFTER: string;

      // Pages module
      ENABLE_PAGES: boolean;
      PAGES_BASE_URL?: string;

      // Finance module (personal domain — monthly batch only)
      ENABLE_FINANCE: boolean;
      FINANCE_SOURCE_MODE: 'api' | 'command';
      FINANCE_API_BASE_URL?: string;
      FINANCE_API_EMAIL?: string;
      FINANCE_API_PASSWORD?: string;
      FINANCE_API_TOTP_SECRET?: string;
      FINANCE_API_TOKEN?: string;
      SCREEN_API_TOKEN?: string;
      FINANCE_SOURCE_CMD?: string;
      FINANCE_SOURCE_CMD_TIMEOUT_MS: number;
      FINANCE_TIMEZONE?: string;
      FINANCE_CURRENCY: string;
      FINANCE_REVIEW_CRON: string;
      FINANCE_DISABLE_REVIEW: boolean;
      FINANCE_COVERAGE_THRESHOLD: string;
      FINANCE_ASSIST_MODEL?: string;
      FINANCE_ASSIST_LIMIT: number;
      FINANCE_DISABLE_ASSIST: boolean;
      FINANCE_TANA_WORKSPACE_ID?: string;

      // Trackers module
      TRACKERS_TILE_EMAIL?: string;
      TRACKERS_TILE_PASSWORD?: string;
      TRACKERS_POLL_MINUTES: number;
      TRACKERS_HISTORY_HOURS: number;
      TRACKERS_RULES_FILE?: string;
      TRACKERS_DISABLE_SYNC: boolean;
      TRACKERS_MAP_TILE_URL?: string;
      TRACKERS_MAP_TILE_ATTRIBUTION?: string;

      // Location module
      LOCATION_FCM_SERVICE_ACCOUNT_FILE?: string;
      LOCATION_REQUEST_SECONDS: number;

      // Briefing module
      ENABLE_BRIEFING: boolean;
      BRIEFING_DISABLE: boolean;
      BRIEFING_DISABLE_ALERTS: boolean;
      BRIEFING_TIMEZONE?: string;
      BRIEFING_CRON: string;
      BRIEFING_ALERT_CRON: string;
      BRIEFING_ALERT_WINDOW_MINUTES: number;
      BRIEFING_GWS_AXI_BIN: string;
      BRIEFING_COMMITMENTS_BIN?: string;
      BRIEFING_COMMITMENTS_ARGS: string;
      /** @deprecated alias for BRIEFING_COMMITMENTS_BIN; used only when it is unset. */
      BRIEFING_HQ_AXI_BIN?: string;
      BRIEFING_CALENDAR_ACCOUNT?: string;
      BRIEFING_TANA_WORKSPACE_ID?: string;
      BRIEFING_PAGE_BASE_URL?: string;

      // Per-meeting briefings (preps)
      ENABLE_MEETING_BRIEFINGS: boolean;
      MEETING_PREP_MODEL?: string;
      MEETING_CONTEXT_BIN?: string;
      MEETING_CONTEXT_ARGS: string;
      MEETING_CRON: string;
      MEETING_REFRESH_AHEAD_HOURS: number;

      // Chat module
      ENABLE_CHAT: boolean;
      SLACK_BOT_TOKEN?: string;
      SLACK_APP_TOKEN?: string;
      SLACK_SIGNING_SECRET?: string;
      SLACK_OWNER_USER_ID?: string;
      AGENT_REPO_PATH?: string;
      BOT_USERNAME?: string;
      CLAUDE_CODE_OAUTH_TOKEN?: string;
      CHAT_CONTEXT_COMMANDS?: string;
      CHAT_MAX_TURNS?: number;
      CHAT_HANDOFF_COMMAND?: string;
      CHAT_HANDOFF_EVENTS?: string;
      CHAT_HANDOFF_AUTHORS?: string;
      CHAT_HANDOFF_TIMEOUT_MS: number;

      // Notify module
      ENABLE_NOTIFY: boolean;
      PUSHOVER_TOKEN?: string;
      PUSHOVER_USER?: string;
      NOTIFY_AGENT_REPO_PATH?: string;
      /** @deprecated use NOTIFY_AGENT_REPO_PATH */
      NOTIFY_HARI_REPO_PATH?: string;
      NOTIFY_COVERAGE_LEDGERS?: string;
      NOTIFY_DISK_PATH: string;
      NOTIFY_DISK_MIN_FREE_GB: number;
      NOTIFY_DISK_MIN_FREE_PCT: number;
      NOTIFY_DISABLE_STALENESS: boolean;
      NOTIFY_STALENESS_CRON?: string;
      NOTIFY_DIGEST_FLUSH_CRON?: string;

      // Session-spawn module
      ENABLE_SESSION_SPAWN: boolean;
      SESSION_SPAWN_CMD?: string;
      SESSION_SPAWN_TIMEOUT_MS: number;
      SESSION_SPAWN_MODEL: string;

      // Ledger module
      ENABLE_LEDGER: boolean;
      LEDGER_DERIVE_CRON: string;
      LEDGER_DERIVE_BATCH_SIZE: number;
      LEDGER_DISABLE_DERIVE: boolean;
      LEDGER_EXTRA_RULES?: string;
      LEDGER_RULES_VERSION_SUFFIX?: string;

      // Slack urgency module
      ENABLE_SLACK_URGENCY: boolean;
      SLACK_URGENCY_USER_TOKEN?: string;
      SLACK_URGENCY_ROSTER?: string;
      SLACK_URGENCY_WATCH_CHANNELS?: string;
      SLACK_URGENCY_MODEL?: string;
      SLACK_URGENCY_TZ?: string;
      SLACK_URGENCY_QUIET_START: number;
      SLACK_URGENCY_QUIET_END: number;
      SLACK_URGENCY_COOLDOWN_MIN: number;
      SLACK_URGENCY_HISTORY_LIMIT: number;
      SLACK_URGENCY_POLL_CRON?: string;
      SLACK_URGENCY_POLL_INTERVAL_MS: number;
      SLACK_URGENCY_DISABLE_POLL: boolean;
    };
  }
}

export default fp(
  async (fastify: FastifyInstance) => {
    await fastify.register(fastifyEnv, {
      confKey: 'config',
      schema: envSchema,
      dotenv: true,
      ajv: {
        customOptions(ajvInstance) {
          ajvInstance.opts.coerceTypes = true;
          return ajvInstance;
        },
      },
    });
  },
  { name: 'env' }
);
