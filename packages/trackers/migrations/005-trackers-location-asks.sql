-- Asking the owner's own devices first.
-- See specs/modules/trackers.md, "With the owner", "Asking first".
--
-- Before stranger-ping opens or re-announces on an other fix, the module asks
-- the location module's registered devices for a fresh position, once per
-- fix. This table keeps those asks, so a later evaluation of the same fix
-- (after a restart too) asks nothing and reads how the requests ended.
--
-- request_id is the location module's request id. It carries no foreign key:
-- that table lives in another module's schema, which may not be present.

CREATE TABLE trackers.location_asks (
    fix_id      UUID NOT NULL REFERENCES trackers.fixes(id) ON DELETE CASCADE,
    request_id  UUID NOT NULL,
    asked_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (fix_id, request_id)
);

CREATE INDEX idx_trackers_location_asks_request ON trackers.location_asks(request_id);

COMMENT ON TABLE trackers.location_asks IS
    'Location requests made before alarming on a fix: one row per (fix, request).';
