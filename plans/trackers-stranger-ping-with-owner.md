---
status: done
depends: [trackers-stranger-ping-close-back-at-anchor]
specs:
  - specs/modules/trackers.md
issues: []
pr: 294
---

# Plan: No stranger-ping while the tracker is next to an owner phone

## Scope

The with-owner test and hold in `specs/modules/trackers.md` ("Rules and
alerts", "With the owner"): before `stranger-ping` opens on an other fix, and
before an open one is re-announced as moved, check whether one of the owner's
phones (a reporting device of the same provider) has a stored position
plausibly next to the fix, allowing for travel between the two times. When the
test fails but a phone was live just before the fix, hold for up to
`withOwnerHoldMinutes` for a fresher phone position. An open condition whose
newest fix passes the test closes. Settings `withOwner`, `withOwnerMeters`,
`withOwnerMinutes`, `withOwnerSpeed`, `withOwnerHoldMinutes` in `defaults` and
per tracker.

The problem it fixes: the owner carries a tracker somewhere, the owner's phone
has not reported the tracker for a while, and a bystander's phone reports it at
the new place. The alarm fired although the tracker was in the owner's pocket,
next to the owner's phone. A phone's stored position lags the phone, which may
be moving, so a fixed distance would miss it; hence the speed allowance.

Out of scope, unchanged: the anchor computation, weak trailing own fixes,
`closeFixes` and the back-at-anchor close, the own-fix close, `missing`,
`stale`, `left-zone`, history import, every message other than the new close.
No migration: phone positions are read from `trackers.fixes`, the hold is
derived from stored fixes and the stranger fix's `observed_at`.

## Steps

1. Spec: the with-owner test, the hold, the close, the five settings, which
   timestamp a phone position carries.
2. Store: `fixesOfTrackersBetween(trackerIds, from, to)` in the SQL and memory
   stores, next to `newestPolledFixes`.
3. Rules: the five settings in `defaults` and per tracker, validated in
   `rules-file.ts`; the `EXAMPLE_` file follows.
4. Conditions: a pure, exported `withOwnerVerdict(fix, phones, phoneFixes,
   settings, now)` returning with / hold / no; in `strangerPing`, close an open
   condition on with, and skip opening or re-announcing on with or hold.

## Validation

- [x] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [x] Phone position 20 m from a stranger fix 800 m from the anchor, 5 minutes
      before it: no stranger-ping. 2 km away with a phone position after the
      fix: opens. Phone last seen 3 hours before: opens at once, no hold.
- [x] The lagging-phone case (660 m, 5.5 minutes, owner at about 2 m/s) stays
      quiet; the same distance 20 s apart opens.
- [x] Hold: phone seen 4 minutes before, 3 km away, nothing newer: no open on
      the first evaluation, opens once `withOwnerHoldMinutes` have passed. A
      phone position after the fix near it keeps it quiet; one far from it opens
      at once. `withOwnerHoldMinutes: 0` opens at once.
- [x] An open stranger-ping closes on the next evaluation when the newest fix
      passes the test, with one notice if announced; re-announce on movement is
      suppressed while with the owner or held.
- [x] `withOwner: false` restores the old behavior in each case.
- [x] A phone-kind tracker without `is_reporter` does not count.
- [x] A test pins `fix_at` as the time of a phone position, not `observed_at`.
- [x] The five settings validate in `defaults` and a tracker entry.
- [x] Every CI step for the package passes locally: the package builds in CI
      order through the server build, `type-check:axi`, `check:skills`.

## Notes

### How the boxes were proven

- `bun test` in `packages/trackers`: 192 pass, the Postgres files skipping
  without `TRACKERS_TEST_DATABASE_URL`. The new cases are in
  `src/with-owner.test.ts` and `src/rules.test.ts` (the with-owner settings).
  With `withOwnerVerdict` forced to `no`, 15 of the 26 new with-owner cases
  fail; the rest are the cases that expect an open either way.
- The hold survives a restart: a fresh `ConditionEngine` over the same store
  keeps holding until `withOwnerHoldMinutes` after the fix's `observed_at`.
- A poller-level case lists an unwatched `PHONE` tracker with its own fix and
  a watched tag with a stranger fix in the same poll: the phone's fix is stored
  with the vendor's time as `fix_at` (and the poll time as `observed_at`), and
  no stranger-ping opens.
- `fixesOfTrackersBetween` in the SQL store is not exercised here: the
  Postgres integration files skip without a database.
- CI steps, one at a time: `bun install --frozen-lockfile`, every package build
  in CI order through the server build, `type-check:axi`, `check:skills`, and
  `bun run test` from the root, all passing.

### What a phone's position is, and its time

- The poll upserts every listed tracker and inserts its last fix whenever the
  fix time is new, watched or not (`poller.ts`), so an owner phone's positions
  are in `trackers.fixes` without a rules entry, one row per new vendor time.
- For Tile a phone's fix is its `last_tile_state`, whose `timestamp` is
  required (a missing one is a contract error), so every stored phone fix has a
  real `fix_at`. The test uses `fix_at`; `observed_at` is used only for the
  hold's clock, on the stranger fix.
- The trackers API names the newest fix's time `last_fix.at`, not
  `last_fix.fix_at`; reading `fix_at` there yields null for every tracker.

### Decisions

- The owner's phones are `is_reporter` trackers of the same provider, not the
  tracker itself. `kind` is not compared: it is provider vocabulary, and the
  provider sets `isReporter` from it (Tile: `PHONE`), so `is_reporter` already
  means "one of the owner's phones".
- Per phone, the position nearest in time to the fix within
  `withOwnerMinutes` is tested; on a tie before and after, either may pass. Any
  one phone passing is enough.
- Pending is per phone: a position in the `withOwnerMinutes` before the fix
  and a newest fix time (`last_fix_at`) before the fix. A phone with a newer
  position, even beyond the window, is not pending; the test then decides.
- The hold's clock is the stranger fix's `observed_at`. A history fix later
  replaced by the poll's report keeps the history row's `observed_at`, so its
  hold can be shorter; history fixes never open anything themselves.
- The close runs only when the newest fix is an other fix, after the own-fix
  and back-at-anchor closes, and never on a hold. It closes even when the
  newest fix is within `jitterMeters` of the anchor.
- Existing tests changed: two in `src/rules.test.ts` that spell out every
  default (`remindHours 0 disables reminders`, `parses the shipped example`)
  gained the five settings. No other existing test changed.
