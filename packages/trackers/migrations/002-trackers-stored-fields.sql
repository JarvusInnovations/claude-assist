-- Trackers store named fields and the reporter id, not the vendor payload.
-- See specs/modules/trackers.md, "A provider hands over named fields".
--
-- Until now each fix kept the vendor's whole tracker detail in `raw` (with
-- `auth_key` stripped). This migration:
--   1. adds `reported_by` to fixes, and `last_reported_by` to the newest fix
--      denormalized on trackers;
--   2. in one pass over fixes, sets `reported_by` from the old payload's
--      `last_tile_state.client_uuid` and rewrites the payload down to the Tile
--      allowlist: flat keys, `battery_status` from the top level of the old
--      payload, the rest from `last_tile_state`. The list is the same as
--      TILE_STATE_DETAIL_KEYS / TILE_TRACKER_DETAIL_KEYS in providers/tile.ts,
--      and like the provider it keeps only keys that carry a value (absent and
--      JSON-null keys are dropped);
--   3. copies each tracker's newest-fix reporter onto `last_reported_by`;
--   4. renames `raw` to `details`.
--
-- Every provider so far is Tile, so every stored payload has the Tile shape.
-- Each payload is decoded once (jsonb_to_record), and the table is touched by
-- one set-based UPDATE, so this is safe on a table that already holds fixes
-- and quick inside plugin startup.

ALTER TABLE trackers.fixes ADD COLUMN reported_by TEXT;

ALTER TABLE trackers.trackers ADD COLUMN last_reported_by TEXT;

UPDATE trackers.fixes SET (reported_by, raw) = (
    SELECT CASE WHEN jsonb_typeof(p.state -> 'client_uuid') = 'string'
                THEN NULLIF(p.state ->> 'client_uuid', '') END,
           jsonb_strip_nulls(jsonb_build_object(
               'owned',                      p.state -> 'owned',
               'connection_state',           p.state -> 'connection_state',
               'lost_timestamp',             p.state -> 'lost_timestamp',
               'battery_level',              p.state -> 'battery_level',
               'altitude',                   p.state -> 'altitude',
               'v_accuracy',                 p.state -> 'v_accuracy',
               'raw_h_accuracy',             p.state -> 'raw_h_accuracy',
               'speed',                      p.state -> 'speed',
               'speed_accuracy',             p.state -> 'speed_accuracy',
               'course',                     p.state -> 'course',
               'course_accuracy',            p.state -> 'course_accuracy',
               'advertised_rssi',            p.state -> 'advertised_rssi',
               'client_rssi',                p.state -> 'client_rssi',
               'discovery_timestamp',        p.state -> 'discovery_timestamp',
               'connection_event_timestamp', p.state -> 'connection_event_timestamp',
               'last_owner_update',          p.state -> 'last_owner_update',
               'battery_status',             p.battery_status))
      FROM (SELECT CASE WHEN jsonb_typeof(x.last_tile_state) = 'object' THEN x.last_tile_state END AS state,
                   x.battery_status
              FROM jsonb_to_record(CASE WHEN jsonb_typeof(raw) = 'object' THEN raw ELSE '{}'::jsonb END)
                   AS x(last_tile_state jsonb, battery_status jsonb)
            OFFSET 0) p
);

UPDATE trackers.trackers t SET last_reported_by = f.reported_by
  FROM trackers.fixes f
 WHERE f.id = t.last_fix_id
   AND f.reported_by IS NOT NULL;

ALTER TABLE trackers.fixes RENAME COLUMN raw TO details;

COMMENT ON COLUMN trackers.fixes.reported_by IS
    'The vendor''s id for the device that reported this fix, as given; never classified.';
COMMENT ON COLUMN trackers.fixes.details IS
    'The provider''s allowlisted extras, flat. Never the vendor payload.';
