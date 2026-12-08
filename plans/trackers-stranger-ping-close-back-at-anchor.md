---
status: in-progress
depends: [trackers-weak-trailing-own-fix]
specs:
  - specs/modules/trackers.md
issues: []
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
- [ ] Every CI step for the package passes locally: the package builds in CI
      order through the server build, `type-check:axi`, `check:skills`,
      `bun run test`.

## Notes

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
- `jitterMeters` is the test for both opening and closing; at exactly
  `jitterMeters` is within, since opening needs strictly farther.
- The close's anchor is the same one the open test uses (median of the newest
  `anchorFixes` own fixes that are not weak trailing, else the oldest polled
  fix).
