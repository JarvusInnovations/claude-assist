---
status: done
depends: [trackers-stranger-ping-signal-bound]
specs:
  - specs/modules/trackers.md
issues: []
pr: 300
---

# Plan: Allow for the reporting phone's motion in stranger-ping

## Scope

The bound's lag term from `trackers-stranger-ping-signal-bound` sat inside the
ceiling. So a report from a phone in a moving car, taken 15 seconds before the
phone heard the tracker, had its allowance cut by the ceiling and raised a
false alarm 180 m from a parked tracker. Two changes to "The bound" in
`specs/modules/trackers.md`:

1. **Move the fix.** When a fix carries a speed and a course, its position is
   moved `speed × lag` along the course to where the phone was when it heard
   the tracker, and that point is tested. The motion part of the bound is then
   only the uncertainty of the move, from `speed_accuracy` and
   `course_accuracy`, or a quarter of the displacement for each when missing.
2. **Motion outside the ceiling.** Without a speed and a course, the scalar
   allowance `|lag| × speed` (3 m/s unknown) stays, but it is added after the
   ceiling: `bound = min(ceiling, max(30, range + accuracy)) + motion`. The
   ceiling means only how far a phone can hear the tracker.

Out of scope, unchanged: the anchor and its radius, the move re-announce (raw
positions against the ceiling), with-owner, settings. No new setting.

## Steps

1. Spec: the signal and motion parts, the move, the residual, the ceiling on
   the signal part only, and the message.
2. `src/bound.ts`: `signalBoundMeters`, `motionReach` (the tested point and
   the motion part), `fixReach` (point plus bound); `fixBoundMeters` becomes
   the signal part plus the scalar lag, for the oldest-fix anchor radius.
3. Conditions: open and back-at-anchor test the reach's point against
   bound + radius; the open body says how far the fix was moved.
4. Tests with synthetic coordinates.

## Validation

- [x] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [x] Move: north, east and back along the course by `speed × lag`; a
      negative lag moves the other way; speed 0 does not move it; no course,
      no speed or no discovery time does not move it.
- [x] Residual: from the two accuracies, and a quarter of the displacement for
      each when missing.
- [x] Ceiling: caps only the signal part; the scalar lag is added after it.
- [x] Engine: a report from a moving phone, far off as reported but near the
      anchor once moved, does not open under a tight ceiling; the same report
      with its course reversed does; the message states the move.
- [x] Every CI step for the package passes locally.

## Notes

### How the boxes were proven

- `bun test` in `packages/trackers`: 261 pass, 0 fail, the Postgres files
  skipping without `TRACKERS_TEST_DATABASE_URL`.
- Move, residual and ceiling: `src/bound.test.ts`. Engine: the last describe
  in `src/stranger-ping.test.ts`.
- CI steps locally: core, trackers and server builds, `type-check:axi`,
  `check:skills`, `bun run test` from the root with no failing package.

### Decisions

- The direction: `discovery_timestamp - fix time` is positive when the phone
  heard the tracker after taking its position, and the fix moves forward along
  the course by `speed x lag`. In a replay against a parked tracker's known
  position, 12 of the 17 reports with a speed and a course came closer, 6 of
  the 7 that moved 50 m or more did, and the opposite sign made them worse
  (median 83 m against 72 m unmoved, worst 285 m).
- Any speed of 0 or more with a course moves the fix; no threshold. Speed 0
  moves it nowhere and adds nothing.
- `fixBoundMeters` stays, as the signal part plus the whole lag allowance,
  for a fix used where it was reported: the oldest-fix anchor's radius.
- The move re-announce still compares raw positions against the ceiling.
- `isBackAtAnchor` takes a reach (point and distance) per fix instead of a
  distance.

### Follow-ups

- None.
