---
status: in-progress
depends: [trackers-stranger-ping-close-back-at-anchor]
specs:
  - specs/modules/trackers.md
issues: []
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

- [ ] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [ ] Phone position 20 m from a stranger fix 800 m from the anchor, 5 minutes
      before it: no stranger-ping. 2 km away with a phone position after the
      fix: opens. Phone last seen 3 hours before: opens at once, no hold.
- [ ] The lagging-phone case (660 m, 5.5 minutes, owner at about 2 m/s) stays
      quiet; the same distance 20 s apart opens.
- [ ] Hold: phone seen 4 minutes before, 3 km away, nothing newer: no open on
      the first evaluation, opens once `withOwnerHoldMinutes` have passed. A
      phone position after the fix near it keeps it quiet; one far from it opens
      at once. `withOwnerHoldMinutes: 0` opens at once.
- [ ] An open stranger-ping closes on the next evaluation when the newest fix
      passes the test, with one notice if announced; re-announce on movement is
      suppressed while with the owner or held.
- [ ] `withOwner: false` restores the old behavior in each case.
- [ ] A phone-kind tracker without `is_reporter` does not count.
- [ ] A test pins `fix_at` as the time of a phone position, not `observed_at`.
- [ ] The five settings validate in `defaults` and a tracker entry.
- [ ] Every CI step for the package passes locally: the package builds in CI
      order through the server build, `type-check:axi`, `check:skills`.

## Notes
