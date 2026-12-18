-- What a stranger-ping opened on.
-- See specs/modules/trackers.md, "Rules and alerts", "What the module keeps
-- about each decision".
--
-- The inputs the condition was opened on: the fix, the anchor, the
-- newest-own-fix test, the with-owner verdict and how asking went. Ids, times
-- and meters only, never a position. Null for other rules and for rows opened
-- before this column existed.

ALTER TABLE trackers.conditions ADD COLUMN decision JSONB;

COMMENT ON COLUMN trackers.conditions.decision IS
    'The inputs a stranger-ping opened on: fix, anchor, newest own fix, with-owner verdict, ask outcome.';
