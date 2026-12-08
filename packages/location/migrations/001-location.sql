-- Location module: where the owner's own devices are, reported by the devices
-- themselves, and a fresh position when the service asks.
-- See specs/modules/location.md.
--
-- A position is where one device was at a stated time, within its accuracy.
-- It is not where the owner is.
--
-- Homes (one home per datum):
--   devices    — one row per device_id the app registered, with its newest
--                position denormalized for cheap reads.
--   positions  — one row per position; never updated or pruned.
--   requests   — one row per request for a fresh position.

CREATE TABLE location.devices (
    device_id         UUID PRIMARY KEY,               -- chosen by the app, once
    name              TEXT NOT NULL,
    platform          TEXT NOT NULL,
    -- How the module can ask this device for a position. Both or neither.
    -- The token is a credential: returned by no route, never logged.
    push_kind         TEXT,
    push_token        TEXT,
    registered_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Set by DELETE: not asked, not one of the owner's devices. Positions stay.
    retired_at        TIMESTAMPTZ,

    -- The newest position, denormalized from location.positions.
    last_position_id  UUID,
    last_at           TIMESTAMPTZ,
    last_latitude     DOUBLE PRECISION,
    last_longitude    DOUBLE PRECISION,
    last_accuracy_meters DOUBLE PRECISION,

    CONSTRAINT devices_push_both CHECK ((push_kind IS NULL) = (push_token IS NULL))
);

CREATE TABLE location.positions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id        UUID NOT NULL REFERENCES location.devices(device_id) ON DELETE CASCADE,
    at               TIMESTAMPTZ NOT NULL,             -- when the device took it
    latitude         DOUBLE PRECISION NOT NULL,
    longitude        DOUBLE PRECISION NOT NULL,
    accuracy_meters  DOUBLE PRECISION,
    altitude_meters  DOUBLE PRECISION,
    speed_mps        DOUBLE PRECISION,
    heading_degrees  DOUBLE PRECISION,
    trigger          TEXT NOT NULL CHECK (trigger IN ('request', 'periodic', 'foreground')),
    request_id       UUID,                             -- the request it answers, as sent
    received_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- A device that resends a position writes nothing; a replay is harmless.
    UNIQUE (device_id, at)
);

CREATE INDEX idx_location_positions_device_time ON location.positions(device_id, at DESC);
CREATE INDEX idx_location_positions_time ON location.positions(at DESC);

ALTER TABLE location.devices
    ADD CONSTRAINT devices_last_position_fk
    FOREIGN KEY (last_position_id) REFERENCES location.positions(id) ON DELETE SET NULL;

-- A request is pending from sent_at until answered or the module's
-- requestSeconds have passed; the status is worked out when read.
CREATE TABLE location.requests (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id        UUID NOT NULL REFERENCES location.devices(device_id) ON DELETE CASCADE,
    reason           TEXT NOT NULL,
    sent_at          TIMESTAMPTZ NOT NULL,
    answered_at      TIMESTAMPTZ,
    position_id      UUID REFERENCES location.positions(id) ON DELETE SET NULL,
    error            TEXT
);

CREATE INDEX idx_location_requests_device_sent ON location.requests(device_id, sent_at DESC);
CREATE INDEX idx_location_requests_sent ON location.requests(sent_at DESC);

COMMENT ON COLUMN location.devices.push_token IS
    'A credential for waking one app on one phone. Returned by no route, never logged.';
