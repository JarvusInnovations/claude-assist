---
status: done
depends: [trackers-weak-trailing-own-fix]
specs:
  - specs/modules/trackers.md
issues: []
pr: 293
---

# Plan: Close stranger-ping when later fixes are back at the anchor

## Scope

A second way for an open `stranger-ping` to close, in
`specs/modules/trackers.md` ("Rules and alerts"): the newest `closeFixes`
fixes stored by the poll are each within `jitterMeters` of the current anchor,
each has a reporter, and the newest of them is an other fix. The setting
`closeFixes` (default 2) in `defaults` and per tracker.

The problem it fixes: `stranger-ping` closed only on an own fix. When one
outlying other fix opened it (or an older anchor rule did), and later other
fixes put the tracker right back at its anchor, the alarm stayed open until an
own phone happened to hear the tracker. The admin showed a red alarm for a
tracker that every recent report placed where it was left.

Out of scope, unchanged: opening, the re-announce on movement, `missing`, the
anchor computation, `stale`, `left-zone`, history import. No migration: the
run is read from `trackers.fixes` by `source`.

## Steps

1. Spec: the second close condition, `closeFixes`, history fixes skipped when
   counting, evaluated on every poll while open, the close message.
2. Store: `newestPolledFixes(trackerId, limit)` in the SQL and memory stores,
   next to `newestFixesFrom`.
3. Rules: `closeFixes` in `defaults` and per tracker, validated in
   `rules-file.ts` as a whole number of at least 1; the `EXAMPLE_` file follows.
4. Conditions: a pure, exported `isBackAtAnchor(run, classOf, anchor,
   jitterMeters, closeFixes)`; while a `stranger-ping` is open, read the run and
   close through the ordinary close path when it holds; a close message that
   says another phone reported it back within `jitterMeters` of its anchor.

## Validation

- [x] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [x] Two other fixes in a row within jitter of the anchor close an announced
      condition with one `notice`; an unannounced one closes with none.
- [x] One other fix within jitter leaves it open with the default
      `closeFixes: 2`, and closes it with `closeFixes: 1` per tracker or in
      `defaults`.
- [x] An other fix beyond jitter, or a fix with no reporter, breaks the run.
- [x] History fixes between the qualifying fixes neither count nor break the
      run, including when a history fix is the newest fix.
- [x] After the close, a new outlying other fix opens a new condition.
- [x] A condition already open, seeded in the store with qualifying fixes
      present, closes on the first poll of a fresh engine and poller, which
      stores no new fix.
- [x] `closeFixes` in `defaults` and in a tracker entry accepts whole numbers of
      at least 1 and rejects 0, negatives, fractions and non-numbers.
- [x] Every CI step for the package passes locally: the package builds in CI
      order through the server build, `type-check:axi`, `check:skills`,
      `bun run test`.

## Notes

### How the boxes were proven

- `bun test` in `packages/trackers`: 165 pass, the Postgres files skipping
  without `TRACKERS_TEST_DATABASE_URL`. The new cases are in
  `src/stranger-ping.test.ts` ("stranger-ping closes when later fixes are back
  at the anchor") and `src/rules.test.ts` (`closeFixes`). With
  `isBackAtAnchor` forced to false, all nine new stranger-ping cases fail.
- The already-open case seeds an announced `stranger-ping` and its fixes
  straight into the memory store, then runs one `TrackerPoller.pollOnce` with a
  fresh `ConditionEngine` whose provider reports the fix already stored
  (`newFixes: 0`). The condition closes on that poll with one `notice`. The
  poller evaluates rules on every successful poll, whether or not a fix is new.
- `newestPolledFixes` in the SQL store is not exercised here: the Postgres
  integration files skip without a database.
- CI steps, one at a time: every package build in CI order through the server
  build, `type-check:axi`, `check:skills`, and `bun run test` from the root.
  Every package passed except one kitchen `beforeEach` in
  `src/services/mealbank.test.ts`, which timed out at 5 s on the machine it ran
  on, as it did for #291 and #292. Nothing in kitchen changed here.

### Decisions

- The close test runs before the "newest fix has no reporter" early return, so
  a history fix on top does not hold an open condition that the polled fixes
  under it would close. It still never runs when the newest fix is own: that
  closes by the existing rule.
- The newest fix of the run must be an other fix. A run whose newest polled
  fix is own, under a newer history fix, is left as before (open): closing it
  is the own-fix rule's job and that rule looks only at the newest fix.
- A polled fix with no reporter breaks the run rather than being skipped: it
  is evidence from nobody known, and the spec already says it never closes.
- `closeFixes` is the length of the run, read as the newest `closeFixes`
  polled fixes; fewer on record means no close.
- Existing tests changed: two in `src/rules.test.ts` that spell out every
  default (`remindHours 0 disables reminders`, `parses the shipped example`)
  gained `closeFixes`. No other existing test changed.
- Left as it is: the first other fix back at the anchor is usually far from
  the fix last announced, so the existing movement rule announces it at
  `interrupt` ("reported again, moved, N m from its anchor") one poll before
  the run closes the condition.
- `jitterMeters` is the test for both opening and closing; at exactly
  `jitterMeters` is within, since opening needs strictly farther.
- The close's anchor is the same one the open test uses (median of the newest
  `anchorFixes` own fixes that are not weak trailing, else the oldest polled
  fix).
