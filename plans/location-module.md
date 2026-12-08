---
status: done
depends: [trackers-stranger-ping-with-owner]
specs:
  - specs/modules/location.md
  - specs/modules/trackers.md
issues: []
pr: 295
---

# Plan: Location module, and trackers asks the owner's phone before it alarms

## Scope

A new module, `packages/location`, per `specs/modules/location.md`: the owner's
devices register themselves, report positions that are kept, and can be asked
for a fresh position through a push requester (Firebase Cloud Messaging first).
And its first reader, in `specs/modules/trackers.md` ("With the owner"): every
registered device counts as one of the owner's phones in the with-owner test,
and `stranger-ping` asks for a fresh position before it opens or re-announces.

The problem it fixes: a vendor's position for the owner's phone lags the phone,
so a tracker in the owner's pocket can still be reported by a passing phone far
from where the vendor last put the owner. The with-owner test allows for travel
and holds a few minutes, which hides most of it and delays real alarms. A fresh
position from the phone itself settles it in seconds.

Out of scope, each its own later plan on the same module: denser sampling and
trails read as a path, named places and geofence events, an admin map of the
trail. The app that reports is a separate repository and has its own plan.

## Steps

1. Package: `packages/location` with the plugin, config schema
   (`LOCATION_FCM_SERVICE_ACCOUNT_FILE`, `LOCATION_REQUEST_SECONDS`), SQL and
   memory stores, and the migration for schema `location` (`devices`,
   `positions`, `requests`). Check the next free migration number at build
   time.
2. Routes: device upsert and retire, position insert (single and batch,
   idempotent on `(device_id, at)`, offset required, five-minute future bound,
   unknown `trigger` rejected), the device list, the trail read, request list
   and `POST /location/requests?wait=`.
3. Requests: `fastify.location.request(reason)`, one pending request per
   device, answered by `request_id`, timed out by `requestSeconds`, the
   `position` event.
4. Requester seam and the `fcm` requester: data-only high-priority message
   with a time to live; `unregistered` clears the device's push; no key file
   means no requester and a line at boot. No network in tests: the requester is
   stubbed.
5. Trackers: registered devices join the owner's phones in the with-owner
   test; `trackers.location_asks`; ask once per fix; hold while pending;
   evaluate on the answering position and on the timer; the three outcomes;
   `withOwnerAsk` in `defaults` and per tracker, validated in `rules-file.ts`,
   and in the `EXAMPLE_` file.
6. Host: register the module in `apps/server`, env schema, README module list.

## Validation

- [x] `bun test` in `packages/location` and `packages/trackers` passes with no
      live database and no network.
- [x] A device registers, re-registers with a new token, and retires; a
      retired or unknown device's position is `404`.
- [x] A position posts `201` once and `200` on replay; a time with no offset,
      a time six minutes ahead, and an unknown `trigger` are each rejected.
- [x] A batch of positions stores the new ones and counts the replays.
- [x] `request()` sends one message per device with `push`, joins a pending
      request and does not send a second, and marks the request answered when
      a position carries its id.
- [x] A request with no answer times out after `requestSeconds`; a late answer
      is stored and marks it answered.
- [x] `unregistered` from the requester clears the device's push; another
      error is recorded and the request is not pending.
- [x] With no key file the module boots, stores positions, and asks nothing.
- [x] Trackers, no location module: every existing with-owner test passes
      unchanged.
- [x] Trackers: an other fix beyond jitter, with a registered device whose
      answering position passes the test, opens nothing and sends no
      notification.
- [x] Trackers: the same, with an answering position far away, opens at once
      on the answer and does not wait for the vendor hold.
- [x] Trackers: no answer within `requestSeconds` falls back to the vendor
      hold and then opens.
- [x] Trackers: the same fix evaluated twice asks once.
- [x] Trackers: `withOwnerAsk: false` asks nothing and still uses registered
      devices' stored positions in the test.
- [x] On the instance: a registered phone answers a real request, and
      `POST /location/requests?wait=20` returns its position.

### How it was validated

- `bun run test` in `packages/location` (35 pass; the Postgres file skips) and
  `packages/trackers` (206 pass; the Postgres files skip): memory stores, a stub
  requester, a stand-in `LocationService`, no network. The FCM requester is
  tested against a stub fetch with a key pair made in the test: the JWT
  verifies, the exchange and the message body are exact, `UNREGISTERED` throws
  `unregistered`.
- The Postgres files (`packages/location/src/store.integration.test.ts`,
  `packages/trackers/src/migration-005.integration.test.ts`, and the existing
  trackers migration tests) pass against a throwaway Postgres 18 container.
- CI steps, one at a time: every package build in CI order through the server
  build, `type-check:axi`, `check:skills`, and the test scripts of core,
  location, trackers and the server.
- On a deployed instance: an Android phone registered with an FCM token, and
  `POST /location/requests?wait=20` returned its position, answered in about
  three seconds with `trigger: request` and the request marked `answered`.

### Decisions

- `fastify.location` also has `requests(ids)`, the current state of given
  requests: trackers needs it to tell pending, answered and ended apart. Each
  request carries `expires_at` and `status` (`pending`, `answered`,
  `timed_out`, `failed`), worked out when read from `sent_at` and
  `requestSeconds`; no column stores it.
- Location devices count toward the vendor-style hold only when nothing was
  asked for the fix. Once asked and nothing answered, the hold is on the
  vendor's reporting devices only, as "Asking first" step 4 says.
- The module asks even when the plain verdict is already a hold.
- A device's position for the test is `nearest(device, fix_at,
  withOwnerMinutes)`: one position, a tie going to the later.
- Re-registering a retired device brings it back; a `PUT` without `push`
  clears it. `GET /location/devices` lists registered devices only.
- `device_id` and `request_id` must be UUIDs (`400`); `trigger: request` needs a
  `request_id`; unknown body keys are ignored. A position naming an unknown
  request, or another device's, is stored and answers nothing.
- The batch form answers `200` with `{ stored, replayed, rejected }`, each
  rejection `{ index, status, error }`; an empty list or more than 500 is `400`
  whole.
- `POST /location/requests` answers `200`; `wait` above 30 is `400`, and the
  wait is also capped at `requestSeconds`.
- Existing tests changed: two in `src/rules.test.ts` that spell out every
  default gained `withOwnerAsk`, and the with-owner settings test covers it;
  `migration-004.integration.test.ts` now applies 004 alone so later
  migrations do not break it. No with-owner test changed.

### After review

- Both FCM calls time out after 10 s; parallel sends share one token
  exchange; the key signs once at boot, and a key that cannot sign leaves the
  module with no requester. `INVALID_ARGUMENT` and `SENDER_ID_MISMATCH` stay
  recorded errors: the docs give the first causes other than the token, and a
  wrong key file would cause the second on every device at once.
- Trackers waits at most 15 s for `location.request()`; past that it decides
  as if nothing was asked, and logs it.
- A replayed position that names a request still answers it, and is emitted
  when it newly does. `fastify.location.position(id)` reads one position.
- `askFirst` reads the asks' states before the phones' positions, does not ask
  about a fix whose fix time is more than `withOwnerMinutes` before now, and
  tests each answering position on its own as well as the nearest in time. A
  passing answer to a re-announce ask closes the open condition.
- The owner's devices are read only for an other fix beyond jitter or an open
  stranger-ping. `LOCATION_REQUEST_SECONDS` is capped at 600.
