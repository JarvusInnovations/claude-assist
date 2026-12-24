---
status: done
depends: [trackers-stranger-ping-with-owner]
specs:
  - specs/modules/trackers.md
issues: []
pr: 303
---

# Plan: Speed-scaled with-owner test, one push per event, moves as notices

## Scope

Three changes to `stranger-ping` in `specs/modules/trackers.md`, "Rules and
alerts", after a car trip on which trackers riding with the owner raised 16
false pushes (9 interrupts, 7 notices):

1. The with-owner allowance scales with the owner phone's own speed around
   the position tested, for the first `withOwnerSpeedSeconds` of the gap.
2. Within one evaluation, `stranger-ping` pushes off the same moment in the
   same place go out as one push naming every tracker.
3. A "moved" re-announce goes at `notice`.

Out of scope: a hold while the owner is moving, near-home weak-report
handling, reporter identity. No migration: every input is already stored.

## Implements

- "With the owner", *The test* and *The phone's speed*: `rate`,
  `allowance(dt)`, the speed's sources, the three new settings.
- "With the owner", *Asking first* steps 3 and 5: the trackers one request
  was made for are evaluated together; timers ending together share one.
- "One push per event".
- The `stranger-ping` bullet: a move is announced at `notice`.
- "Configuration": the example defaults.

## Approach

1. Spec first.
2. `with-owner.ts`: `withOwnerAllowance`, `phoneSpeedAt`, three settings,
   the verdict carries the rate used. `PhonePosition` gains an optional
   reported `speed`.
3. `conditions.ts`: vendor phone fixes read 10 minutes wider so P has a
   neighbor; location positions carry `speed_mps`; the answering-position
   test in `askFirst` uses the same allowance. A batch of pending
   `stranger-ping` pushes per evaluation, grouped and sent after the loop.
   `message()` sends a move at `notice`.
4. `index.ts`: `AskFollowUp` evaluates every tracker of an answered request
   in one evaluation, and coalesces timers by end time.
5. `rules-file.ts`, `types.ts`, `EXAMPLE_rules.json`: the three settings.

## Validation

- [x] A driving phone (reported speed, or neighbor-derived) keeps a report
      hundreds of meters off quiet; the same report beside a phone at rest
      still opens, exactly as before.
- [x] dt beyond `withOwnerSpeedSeconds` accrues at `withOwnerSpeed`; the cap
      holds; a neighbor more than 10 minutes off gives a speed of 0.
- [x] The answering position in `askFirst` uses the same allowance.
- [x] Three trackers opening off one report send one interrupt naming all
      three; a far-apart pair sends two; a failed grouped push leaves all
      unannounced and retries.
- [x] A move goes at `notice`; the first open keeps `interrupt`.
- [x] Rules file: defaults with the settings absent, set per tracker and in
      `defaults`, bad values rejected.
- [x] Package tests and the build (tsc) pass.
- [x] A local replay of the car trip's stored data turns the 16 false pushes
      into zero or near zero.

## Risks / unknowns

- **Left behind while driving off**: a stranger's report in the first minute
  or two after the owner drives away from a tracker is taken for with the
  owner. The next report alarms.
- **A concurrent branch** (newest own fix before opening) touches the same
  part of `conditions.ts`; whichever lands second rebases.

## Notes

- Replay of the car trip's stored data through the engine (local, not in the
  repo): `main` sends 14 tracker pushes (8 interrupt, 6 notice), matching what
  was sent; this branch sends 0. With the speed scaling off, grouping and
  notice moves alone give 11 (3 interrupt, 8 notice).
- Grouping is limited to `stranger-ping`: it is the only rule whose opens
  come off a stranger's report. `evaluateNow` grouped nothing before, so the
  batch is new, not an extension of an existing mechanism.
- A location position carries no neighbor (the location contract hands out
  one position per device near a time), so its speed is its `speed_mps` or 0.
