-- Trackers module: a location log for the owner's Bluetooth trackers, with
-- alerts on conditions the vendor's app does not raise (a tracker gone quiet,
-- a tracker outside its zone). See specs/modules/trackers.md.
--
-- A fix is where SOME phone was when it heard the tracker, not where the
-- tracker is now. The log stores what the vendor reported, as reported.
--
-- Homes (one home per datum):
--   trackers        — one row per (provider, provider_tracker_id), with the
--                     newest fix denormalized for cheap reads.
--   fixes           — one row per distinct fix; never updated or pruned.
--   conditions      — one row per rule opening for a tracker.
--   provider_state  — one row per provider: the stable client id.

CREATE TABLE trackers.trackers (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider             TEXT NOT NULL,               -- e.g. 'tile'
    provider_tracker_id  TEXT NOT NULL,               -- the vendor's id
    name                 TEXT NOT NULL,
    kind                 TEXT,
    first_seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_polled_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Set when the vendor stops listing the tracker; cleared when it returns.
    missing_since        TIMESTAMPTZ,

    -- The newest fix, denormalized from trackers.fixes.
    last_fix_id          UUID,
    last_fix_at          TIMESTAMPTZ,
    last_latitude        DOUBLE PRECISION,
    last_longitude       DOUBLE PRECISION,
    last_accuracy_meters DOUBLE PRECISION,

    UNIQUE (provider, provider_tracker_id)
);

CREATE TABLE trackers.fixes (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tracker_id       UUID NOT NULL REFERENCES trackers.trackers(id) ON DELETE CASCADE,
    fix_at           TIMESTAMPTZ NOT NULL,            -- the vendor's fix time, never the poll time
    latitude         DOUBLE PRECISION NOT NULL,
    longitude        DOUBLE PRECISION NOT NULL,
    accuracy_meters  DOUBLE PRECISION,
    observed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),  -- when we first saw it
    raw              JSONB NOT NULL DEFAULT '{}'::jsonb,  -- the vendor payload, as received
    -- A poll that sees the same fix again writes nothing; a replay is harmless.
    UNIQUE (tracker_id, fix_at)
);

CREATE INDEX idx_trackers_fixes_tracker_time ON trackers.fixes(tracker_id, fix_at DESC);

ALTER TABLE trackers.trackers
    ADD CONSTRAINT trackers_last_fix_fk
    FOREIGN KEY (last_fix_id) REFERENCES trackers.fixes(id) ON DELETE SET NULL;

-- A condition is a rule that is open for a tracker. Notifications go out on
-- the transition (open, close) and on a capped reminder, never on every poll.
CREATE TABLE trackers.conditions (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tracker_id        UUID NOT NULL REFERENCES trackers.trackers(id) ON DELETE CASCADE,
    rule              TEXT NOT NULL CHECK (rule IN ('stale', 'left-zone')),
    priority          TEXT NOT NULL,                  -- the priority the open was announced at
    opened_at         TIMESTAMPTZ NOT NULL,
    opened_fix_id     UUID REFERENCES trackers.fixes(id) ON DELETE SET NULL,
    announced_at      TIMESTAMPTZ,                    -- NULL until a notification went out
    last_reminded_at  TIMESTAMPTZ,
    closed_at         TIMESTAMPTZ
);

-- At most one open condition per (tracker, rule).
CREATE UNIQUE INDEX idx_trackers_conditions_open
    ON trackers.conditions(tracker_id, rule)
    WHERE closed_at IS NULL;
CREATE INDEX idx_trackers_conditions_opened ON trackers.conditions(opened_at DESC);

-- The stable client id, generated once per instance and never minted per
-- boot, so the vendor account does not accumulate clients.
CREATE TABLE trackers.provider_state (
    provider    TEXT PRIMARY KEY,
    client_id   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
