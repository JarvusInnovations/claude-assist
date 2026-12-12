---
status: done
depends: []
specs:
  - specs/modules/pages.md
issues: []
pr: 297
---

# Plan: quiet pages — a page option that stops responses from notifying

## Scope

In: a per-page `notify_responses` setting (default `true`, so every existing page
keeps its behavior). A page published with it `false` appends and queues responses
exactly as before but dispatches no notification for them, with the one carve-out
the spec keeps: a cook-mode write failure still notifies at `notice`. The setting
rides the publish API, the in-process publish seam, the index contract, the
`pages-axi publish` CLI (`--no-notify`), the `assist-pages` skill, and the admin
Pages tab (a `quiet` badge).

Out: per-response opt-out (the publisher, not each poster, decides — see the
spec's new principle); muting other dispatch paths; any change to how digest
batching works for pages that do notify; a `--no-notify` flag on
`publish-worksheet` (a worksheet is a human submission surface — the API accepts
the field on a worksheet publish, but the CLI does not advertise it).

## Implements

- `specs/modules/pages.md`
  - § Data model — `notify_responses` on `pages.pages`.
  - § Publish + versioning — `notifyResponses` applies on create, left untouched
    on a republish that does not pass it.
  - § Responses — a quiet page dispatches nothing; the row, counts, and queue are
    unchanged; `digest_optin` has no effect on it.
  - § Order of writes — the cook-mode failure notice fires on a quiet page too.
  - § API surface / § Index contract — `notify_responses` in the publish body and
    in every index item.
  - § Admin surface — `quiet` badge in place of `digest` on a quiet page.
  - § Agent tooling — `pages-axi publish --no-notify`.
  - § Principles — *a notification means a person should look*.

## Approach

1. Migration `005-notify-responses.sql`: add `notify_responses BOOLEAN NOT NULL
   DEFAULT TRUE` to `pages.pages`. Existing rows backfill to `true` by default.
2. `PageRecord.notifyResponses` and `PublishInput.notifyResponses?`; the Postgres
   and in-memory stores set it on create (`?? true`) and keep the existing value
   on a republish that omits it — the same shape `digestOptin` already has.
3. The publisher seam (`packages/pages/src/publisher.ts`) and its core interface
   (`PagePublishInput`) pass `notifyResponses` through when given.
4. `POST /api/pages` accepts `notify_responses`; `GET /api/pages` returns it.
5. `POST /api/pages/:slug/responses`: dispatch only when the page notifies or the
   cook-mode write failed; priority logic is otherwise unchanged.
6. `pages-axi publish --no-notify` sends `notify_responses: false`; the reference
   and the skill text say when to use it; rebuild the bundle + spliced SKILL.md.
7. Admin: `notify_responses` on the page type; `quiet` badge on the Pages tab.

## Validation

- [x] A response to a quiet page is appended (201) and dispatches no notification.
- [x] A quiet page that is also digest-opted dispatches nothing.
- [x] A cook-mode write failure on a quiet page still notifies at `notice`.
- [x] A republish that omits `notify_responses` keeps the page quiet; one that
      passes `true` makes it notify again.
- [x] A page published without the field notifies exactly as before (default
      `true`), and `GET /api/pages` reports `notify_responses` for every page.
- [ ] `pages-axi publish --no-notify` publishes a quiet page, and
      `bun run check:skills` passes with the rebuilt bundle and SKILL.md.
- [ ] The admin Pages tab shows `quiet` on a quiet page and still shows `digest`
      on a digest-opted page that notifies.
- [ ] On a deployed instance: a sync job posting to a quiet page every few
      minutes produces no notifications while its data still arrives.

## Risks / unknowns

- **A page silenced by mistake** — a quiet page whose responses a human did need.
  Mitigated by the default (`true`), by the cook-failure carve-out, and by the
  `quiet` badge plus the unchanged `unprocessed_count` making it visible in the
  admin tab and the CLI home view.

## Notes

- Validated by `packages/pages` tests (174 pass: the API cases above against the
  in-memory store, the cook-failure carve-out in the worksheet suite, and store
  republish semantics), plus `packages/kitchen`, `packages/core`, `apps/server`
  tests, `bun run build`, `type-check:axi`, and `check:skills`.
- Left unchecked until the deploy: the CLI criterion (built and drift-checked, not
  yet run against a live server), the admin badge (type-checked, not yet seen
  rendered), and the deployed-instance criterion. The Postgres store path
  (migration 005 + `PgPagesStore`) has no automated test here — the module's store
  tests run against the in-memory store — so its first real exercise is the
  migration on deploy; the deployed-instance criterion covers it.
- `bun run build:skills` restamps every bundle's VERSION; only the pages bundle
  is committed, since `check:skills` ignores the stamp.

## Follow-ups

- Tracked as: closing the three unchecked criteria after this deploys.
