---
status: done
depends: [trackers-weak-trailing-own-fix, trackers-stranger-ping-with-owner]
specs:
  - specs/modules/trackers.md
issues: []
pr: 299
---

# Plan: A per-fix signal bound for stranger-ping, and moving own fixes out of the anchor

## Scope

Two changes to `stranger-ping` in `specs/modules/trackers.md`, both from a
replay of real reports for a long-range tag in a parked car.

1. **The bound.** The test "is this other fix still consistent with the
   tracker being at its anchor" was one flat distance, `jitterMeters`. A
   long-range tag is heard by phones passing up to about 140 m away, and each
   report carries the phone's position, so a flat distance tight enough to
   catch a move floods alerts from street scatter, and one loose enough to stop
   the flood misses a strong report from a phone right beside a moved tracker.
   The bound is worked out per fix from its signal reading and accuracy:
   `min(ceilingMeters, max(30, range(rssi) + accuracy))`, with `range` 20 m at
   -60 dBm or stronger, rising 4.125 m per dB to 185 m at -100 or weaker. No
   reading means the ceiling. `ceilingMeters` (default 75) replaces
   `jitterMeters`, which stays as a deprecated alias.
2. **The anchor.** An own fix taken by a phone on the move with no usable
   signal (no reading, a reading of 0, or a weak one) says where the phone was
   going, not where the tracker is. It is now weak trailing, so it stays out of
   the anchor (and is skipped by the estimate like any weak trailing fix). New
   setting `movingSpeed` (default 1 m/s). The vendor's 0 is no longer read as a
   signal reading anywhere, so an earlier own fix at 0 no longer counts as a
   "stronger" fix in the faint-after-strong test either.

Out of scope, unchanged: the with-owner test and its `withOwnerMeters`,
`left-zone`, `stale`, `missing`, history import, storage. No migration:
`advertised_rssi` and `speed` are already in `details`.

## Steps

1. Spec: the signal reading and moving definitions, the second weak trailing
   case, the bound and its formula, `ceilingMeters` with `jitterMeters` as an
   alias, the close message's distance, the example rules file.
2. `src/bound.ts`: a pure `signalRangeMeters(rssi)` and
   `fixBoundMeters(fix, ceilingMeters)`, with unit tests.
3. `src/weak-fix.ts`: `advertisedRssi` returns null for 0 or above; a moving
   own fix with no reading or a weak one is weak trailing; `movingSpeed` in the
   settings.
4. Rules: `ceilingMeters` and `movingSpeed` in `defaults` and per tracker,
   `jitterMeters` read as the alias, one resolver for the ceiling.
5. Conditions: open on `distance > bound(newest)`; `isBackAtAnchor` takes a
   per-fix bound; the move re-announce compares with `ceilingMeters`; the open
   body states the bound and the close message states the largest bound in the
   run.
6. `EXAMPLE_rules.json` follows.

## Validation

- [x] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [x] Bound: the curve's end points and slope, clamping to the floor and the
      ceiling, a ceiling under the floor, no reading (missing, 0, positive,
      non-number) or no accuracy giving the ceiling.
- [x] Anchor: an own fix with a reading of 0 and a walking speed, taken after a
      good own fix, stays out of the anchor and a stranger beside the good fix
      opens nothing; with `ignoreWeakOwnFixes: false` it is in. A weak moving
      own fix stays out too; a strong moving one and a still one with no reading
      stay in.
- [x] Open: a strong, precise other fix 60 m off opens with the default
      ceiling; a weak one 60 m off does not; a fix with no reading uses the
      ceiling.
- [x] Close: the run is tested against each fix's own bound, and the notice
      states the largest one.
- [x] Rules: `ceilingMeters` and `movingSpeed` validate in `defaults` and per
      tracker; `jitterMeters` still works per tracker and in `defaults`, and
      `ceilingMeters` wins over it at the same level.
- [x] Every CI step for the package passes locally: the package build, the
      server build, `type-check:axi`, `check:skills`, `bun run test`.

## Notes

### How the boxes were proven

- `bun test` in `packages/trackers`: 241 pass, 26 skip (the Postgres files,
  without `TRACKERS_TEST_DATABASE_URL`), 0 fail.
- Bound: `src/bound.test.ts`. Weak trailing and moving: `src/weak-fix.test.ts`.
  Open, close, re-announce, anchor and `pickAnchorFixes`:
  `src/stranger-ping.test.ts`. Settings and the alias: `src/rules.test.ts`.
- CI steps, one at a time: every package build in CI order through the server
  build, `type-check:axi`, `check:skills`, and `bun run test` from the root,
  every package 0 fail.

### Decisions

- `ceilingMeters` replaces `jitterMeters` in `RulesDefaults`. The parser reads
  `defaults.jitterMeters` into it when `ceilingMeters` is absent. A tracker
  entry keeps both optional keys, and `ceilingFor(entry, defaults)` resolves
  them: the entry's `ceilingMeters`, then the entry's `jitterMeters`, then the
  defaults. `jitterMeters` keeps its old validation (0 or more) so an existing
  file still parses. `ceilingMeters` must be above 0.
- The re-announce stays a flat comparison against the ceiling, so a strong
  report a little way from the last one does not interrupt again.
- A moving own fix with a weak reading, not only one with no reading, is weak
  trailing. A replay showed a faint own report from a phone passing at walking
  pace keeping a parked tag's anchor off by about as much as the walk-away fix
  did. With only the no-reading case, the replay's anchor stayed wrong and the
  bound opened more alarms than the flat distance did.
- The curve's numbers are constants in `bound.ts`. Only the ceiling and
  `movingSpeed` are settings.
- A fix with no accuracy gets the ceiling, the same as one with no reading.

### Follow-ups

- None.
