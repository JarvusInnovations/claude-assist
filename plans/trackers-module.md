---
status: in-progress
depends: []
specs:
  - specs/modules/trackers.md
issues: []
pr: 286
---

# Plan: Trackers module — poll, log and alert on Bluetooth tracker fixes

> **In progress:** steps 1–9 are done and the vendor contract is confirmed; the
> live-instance check still needs a deployed instance.

## Scope

The whole of `specs/modules/trackers.md` with its first provider: a new
`packages/trackers` plugin that polls the vendor cloud on a schedule, stores
every distinct fix, evaluates the `stale` and `left-zone` rules after each
successful poll, and notifies on transitions.

Out of scope: the vendor history endpoint, any write to the vendor (ring, mark
lost), a map UI, an AXI CLI (add when an agent needs more than the HTTP routes),
and the local Bluetooth presence provider.

## Implements

- **§ Providers** — the `TrackerProvider` seam, typed errors, the fetch client.
- **§ The poll** — the task, new-fix-only inserts, the failed-poll rule.
- **§ Rules and alerts** — conditions, transitions, reminders, bodies.
- **§ Storage**, **§ Configuration**, **§ HTTP surface**.

## Approach

1. **Confirm the contract before writing the client.** With the operator's
   account, on the operator's machine, make the three calls by hand (register a
   client, open a session, list trackers with state) and save one redacted
   response per call as a test fixture. The API is undocumented, so the fixtures
   are the contract the client is written against. No account data in the
   repo: ids, names, coordinates and tokens in fixtures are replaced.
   **Done differently.** The client was first written from the open-source
   `pytile` client (2024.12.0), then run unchanged against a live account on
   2026-12-06, and it matched. The fixture shape (`tile-detail-live-shape.json`)
   is recorded from that run; every value in it is invented. See Notes.
2. **Package skeleton**: `packages/trackers` as a `createPlugin()` plugin, added
   to the workspace, the `.dockerignore` whitelist and the Dockerfile, and
   registered in the host after notify.
3. **Migration `001-trackers.sql`**: the four tables in the spec.
4. **Provider**: `src/providers/tile.ts`, native `fetch` with `fetchImpl`,
   stable client id from `trackers.provider_state`, in-memory session with one
   re-login on rejection, timestamp normalization, typed errors.
5. **Store**: `src/store.ts` (Postgres) and `src/memory-store.ts` (tests).
6. **Poller**: `src/poller.ts`, one pass as the spec's five steps, heartbeat on
   success only.
7. **Rules**: `src/rules.ts` pure functions (haversine distance, zone test with
   accuracy, staleness), `src/conditions.ts` for open, remind and close, and
   `src/rules-file.ts` for the instance file with reload on change.
8. **Routes**: `src/routes.ts`, the three reads.
9. **Config**: the `TRACKERS_*` block in the host env schema and `.env.example`,
   plus the `EXAMPLE_` rules file.

## Validation

- [x] `bun test` passes with no live database and no network.
- [x] Provider tests: fixtures parse; seconds and milliseconds both normalize;
      a rejected session re-logs in once, then raises `unauthenticated`; a
      changed shape raises `contract`. (Against the fixtures, whose shape the next
      box confirms.)
- [x] The fixtures are confirmed against a live account (plan step 1): the
      client ran unchanged against all four calls, the detail fixture's key
      set is recorded from that run (values invented), and the provider tests
      pass against it.
- [x] Poller tests: a repeated fix inserts nothing; a new fix inserts one row;
      a failed poll writes nothing, evaluates no rule and does not beat.
- [x] Rule tests: `stale` opens at the threshold and closes on a new fix;
      `left-zone` does not open inside `radius + accuracy`; a transition
      notifies once; a reminder fires after `remindHours` at `notice`.
- [x] Unconfigured boot: routes register, nothing is scheduled, one log line.
- [ ] On a live instance: the poll task appears in `GET /api/scheduler/tasks`,
      trackers and fixes appear after one run, the heartbeat is registered, and
      a forced stale threshold produces one notification.

## Risks

- **The vendor changes or blocks the API.** Accepted. It surfaces as a failed
  poll and a stale heartbeat, never as a false "tracker is quiet".
- **Noisy staleness.** Thresholds are per tracker and reminders are capped at
  one a day. Tune in the instance file after a week of real data.

## Notes

### Vendor contract: derived from pytile, confirmed live

The client follows `pytile` 2024.12.0 (`pytile/api.py`, `pytile/tile.py`). It
was run against a live account on 2026-12-06 and matched unchanged: all four
calls answered 200, auth is the `session` cookie, timestamps are milliseconds,
no 412 was seen, and `tile_type` values were `TILE` and `PHONE`. The fixture
shape in `packages/trackers/src/providers/fixtures/tile/` is recorded from
that run (`tile-detail-live-shape.json` carries the full key set); every value
is invented: zero UUIDs, `EXAMPLE` names, coordinates near 0,0. Confirmed,
except where marked:

- Base URL `https://production.tile-api.com/api/v1`; headers `User-Agent`,
  `tile_api_version: 1.0`, `tile_app_id: ios-tile-production`,
  `tile_app_version: 2.89.1.4774`, `tile_client_uuid`.
- `PUT clients/{uuid}` with a form body (`app_id`, `app_version`, `locale`)
  registers the client; its response body is not read.
- `POST clients/{uuid}/sessions` with a form body (`email`, `password`) returns
  `result.session_expiration_timestamp`. The session rides on the cookie the
  vendor sets (pytile relies on aiohttp's cookie jar; it sends no auth header).
- "List trackers with state" is two endpoints: `GET tiles/tile_states` gives
  `result[].tile_id`, then `GET tiles/{id}` per tracker gives
  `result.{tile_uuid, name, tile_type, last_tile_state}`. A detail answering
  412 is skipped (pytile notes this for label-type trackers; not seen live).
- `last_tile_state.{latitude, longitude, h_accuracy, timestamp}` is the fix;
  pytile reads `timestamp` as milliseconds, and the client also accepts seconds.
- 401 means rejected credentials (from pytile; not exercised live).
- A live detail also carries `auth_key`, a per-tracker secret. It is stripped
  before the payload is stored as `raw`, and no route serves `raw`.

### Where the build goes past or reads into the spec

- A failed detail call (anything but 412) fails the whole listing, so a
  tracker is never marked missing because one call failed.
- `left-zone` closes only when the fix itself is inside the radius; a fix
  between `radius` and `radius + accuracy` neither opens nor closes it.
- `stale` also closes, with its own wording, when a raised threshold puts the
  newest fix back under it.
- A tracker dropped from the rules file (or a zone removed from it) has its
  open conditions closed silently.
- An open whose notification failed stays unannounced and is retried on the
  next successful poll at its original priority.
- The rules file accepts an optional `defaults.staleHours` (default 24).
- No `ENABLE_TRACKERS` flag: the spec lists none, so the module always
  registers (and runs its migration); without vendor credentials it only
  serves its read routes.
- The `PgTrackerStore` SQL has no test against a real Postgres in this repo's
  offline suite; the memory store mirrors its invariants.

## Follow-ups

(populated at closeout)
