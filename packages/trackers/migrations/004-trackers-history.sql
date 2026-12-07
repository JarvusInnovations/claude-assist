-- Filling gaps in the log from vendor history.
-- See specs/modules/trackers.md, "Filling gaps from vendor history".
--
-- This migration:
--   1. adds `source` to fixes: `poll` for a fix the poll stored, `history` for
--      one brought in from the vendor's history. Every fix stored so far came
--      from the poll, so existing rows are `poll`;
--   2. adds `history_synced_through` to trackers: how far the history task
--      has asked for that tracker. NULL means never, and the next run asks for
--      the last 30 days.
--
-- A constant default is stored in the catalog, not written into each row, so
-- adding `source` does not rewrite the table. The CHECK is validated by one
-- scan of the existing rows, with no rewrite. Both statements are quick inside
-- plugin startup on a table that already holds fixes.

ALTER TABLE trackers.fixes
    ADD COLUMN source TEXT NOT NULL DEFAULT 'poll'
    CONSTRAINT fixes_source_check CHECK (source IN ('poll', 'history'));

ALTER TABLE trackers.trackers ADD COLUMN history_synced_through TIMESTAMPTZ;

COMMENT ON COLUMN trackers.fixes.source IS
    'Where the fix came from: poll (the module''s own poll) or history (the vendor''s history, no reporter).';
COMMENT ON COLUMN trackers.trackers.history_synced_through IS
    'The end of the last vendor-history range fetched for this tracker; NULL until the first run.';
