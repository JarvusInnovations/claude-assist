-- Quiet pages (specs/modules/pages.md § Responses).
--
-- `notify_responses = FALSE` marks a page whose response channel carries
-- machine-posted data rather than a person's submission: its responses are
-- appended and queued as on any page, but dispatch no notification. The one
-- exception is a cook-mode write failure, which notifies regardless.
--
-- Additive with a TRUE default, so every existing page keeps notifying.

ALTER TABLE pages.pages
    ADD COLUMN notify_responses BOOLEAN NOT NULL DEFAULT TRUE;
