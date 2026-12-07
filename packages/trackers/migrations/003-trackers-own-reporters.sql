-- Whose phone reported a fix, and the stranger-ping / missing alarms.
-- See specs/modules/trackers.md, "Whose phone reported it" and "Rules and alerts".
--
-- This migration:
--   1. adds `is_reporter` to trackers: one of the owner's phones, not a tag.
--      Every provider so far is Tile, whose phones are trackers of kind PHONE,
--      so existing rows are backfilled from `kind`;
--   2. creates `own_reporters`: one row per (provider, reporter_id) seen on a
--      reporting device's own fix, and backfills it from the fixes already
--      stored (the earliest such fix gives `first_seen_at` and the tracker);
--   3. adds `announced_fix_id` to conditions, the fix the last announcement was
--      about, which stranger-ping re-announces against and `missing` uses to
--      announce each new fix once;
--   4. widens the conditions rule check to the two new rule names.
--
-- Classifying a fix as own / other / unknown is done when read, never stored,
-- so a fix stored before its reporter was learned is classed correctly later.
-- The backfill is one set-based INSERT, quick inside plugin startup.

ALTER TABLE trackers.trackers ADD COLUMN is_reporter BOOLEAN NOT NULL DEFAULT false;

UPDATE trackers.trackers SET is_reporter = true WHERE provider = 'tile' AND kind = 'PHONE';

CREATE TABLE trackers.own_reporters (
    provider       TEXT NOT NULL,
    reporter_id    TEXT NOT NULL,                -- the vendor's id, as given
    -- The reporting device the id was seen on.
    tracker_id     UUID REFERENCES trackers.trackers(id) ON DELETE SET NULL,
    first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider, reporter_id)
);

INSERT INTO trackers.own_reporters (provider, reporter_id, tracker_id, first_seen_at)
SELECT DISTINCT ON (t.provider, f.reported_by)
       t.provider, f.reported_by, t.id, f.fix_at
  FROM trackers.fixes f
  JOIN trackers.trackers t ON t.id = f.tracker_id
 WHERE t.is_reporter
   AND f.reported_by IS NOT NULL
 ORDER BY t.provider, f.reported_by, f.fix_at
ON CONFLICT (provider, reporter_id) DO NOTHING;

ALTER TABLE trackers.conditions
    ADD COLUMN announced_fix_id UUID REFERENCES trackers.fixes(id) ON DELETE SET NULL;

ALTER TABLE trackers.conditions DROP CONSTRAINT conditions_rule_check;
ALTER TABLE trackers.conditions
    ADD CONSTRAINT conditions_rule_check
    CHECK (rule IN ('stale', 'left-zone', 'stranger-ping', 'missing'));

COMMENT ON COLUMN trackers.trackers.is_reporter IS
    'One of the owner''s phones (a reporting device), not a tag.';
COMMENT ON TABLE trackers.own_reporters IS
    'Reporter ids seen on a reporting device''s own fix: a fix with one of these is the owner''s.';
