---
status: in-progress
depends: [trackers-stranger-ping-with-owner]
specs:
  - specs/modules/location.md
  - specs/modules/trackers.md
issues: []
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

- [ ] `bun test` in `packages/location` and `packages/trackers` passes with no
      live database and no network.
- [ ] A device registers, re-registers with a new token, and retires; a
      retired or unknown device's position is `404`.
- [ ] A position posts `201` once and `200` on replay; a time with no offset,
      a time six minutes ahead, and an unknown `trigger` are each rejected.
- [ ] A batch of positions stores the new ones and counts the replays.
- [ ] `request()` sends one message per device with `push`, joins a pending
      request and does not send a second, and marks the request answered when
      a position carries its id.
- [ ] A request with no answer times out after `requestSeconds`; a late answer
      is stored and marks it answered.
- [ ] `unregistered` from the requester clears the device's push; another
      error is recorded and the request is not pending.
- [ ] With no key file the module boots, stores positions, and asks nothing.
- [ ] Trackers, no location module: every existing with-owner test passes
      unchanged.
- [ ] Trackers: an other fix beyond jitter, with a registered device whose
      answering position passes the test, opens nothing and sends no
      notification.
- [ ] Trackers: the same, with an answering position far away, opens at once
      on the answer and does not wait for the vendor hold.
- [ ] Trackers: no answer within `requestSeconds` falls back to the vendor
      hold and then opens.
- [ ] Trackers: the same fix evaluated twice asks once.
- [ ] Trackers: `withOwnerAsk: false` asks nothing and still uses registered
      devices' stored positions in the test.
- [ ] On the instance: a registered phone answers a real request, and
      `POST /location/requests?wait=20` returns its position.
