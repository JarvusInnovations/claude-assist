---
status: in-progress
depends: [trackers-stranger-ping-with-owner, trackers-weak-trailing-own-fix]
specs:
  - specs/modules/trackers.md
issues: []
---

# Plan: Test a stranger's ping against the newest own fix before opening

## Scope

"The newest own fix" and "What the module keeps about each decision" in
`specs/modules/trackers.md`, the setting `newestOwnMinutes`, and the line an
opening message gains when the owner's phone was asked and did not answer.

The problem it fixes: the anchor is the median of the newest `anchorFixes` own
fixes, which lags a tracker that has just moved. A replay of a false alarm:
the owner carried a bag some 500 m and sat down with it. The owner's phone
reported it twice at the new place, then a stranger's phone reported it about
a meter from those two own fixes, 22 minutes after the newer one. Three of the
five own fixes in the median were still at the old place, so the anchor was
there and the fix was 517 m from it. The owner's phone had no position within
`withOwnerMinutes` of the fix, the app asked for a fresh position did not
answer, and the condition opened. It closed half an hour later on the next own
fix.

Out of scope, unchanged: the anchor itself, the close tests (a weak trailing
own fix still closes `stranger-ping`), re-announcement, `missing`, `stale`,
`left-zone`, the with-owner window and the estimate.

## Implements

- `specs/modules/trackers.md`, "Rules and alerts": the newest-own-fix test
  before opening, which own fix counts (not weak trailing, no older than
  `newestOwnMinutes` before the fix, accuracy not read), the decision record on
  an opened condition and the log line for one not opened, and the opening
  message line for an ask with no answer.
- "Storage": `trackers.conditions.decision`.
- "Configuration": `newestOwnMinutes` in the example file.

## Approach

1. Spec first (this branch's first commit).
2. Migration `006-trackers-condition-decision.sql`: a nullable `decision JSONB`
   on `trackers.conditions`. The store and the memory store take an optional
   `decision` on `openCondition` and return it parsed.
3. Rules: `newestOwnMinutes` in `defaults` and per tracker, validated like the
   other positive numbers; the example file gains it.
4. Conditions: the anchor lookup also returns the newest own fix that is not
   weak trailing (each own fix judged against the ones read before it, as for
   the anchor). In the open path, after the anchor test and before the
   with-owner test, a counted newest own fix within the fix's bound plus the
   anchor radius keeps it quiet. `askFirst` reports how asking went next to its
   verdict. The open carries a `decision` object; a fix beyond the anchor that
   does not open logs one.
5. Message: an open whose ask went unanswered says so.

## Validation

- [ ] Spec change merged with the code, in this one PR.
- [ ] Stale median, synthetic coordinates: three own fixes at an old place,
      the two newest own fixes 500 m away, a strong other fix a meter from
      those two 22 minutes later: no condition opens and no phone is asked.
- [ ] Theft: the same anchor and newest own fix, a stranger's fix 500 m from
      both: it opens, and its `decision` names the newest own fix and the
      distance it failed.
- [ ] Stale newest own fix: the newest own fix older than `newestOwnMinutes`
      before the fix: it opens, `decision` says too old; with
      `newestOwnMinutes` raised it does not.
- [ ] Weak newest own fix: a weak trailing own fix at the new place and the
      stranger's fix beside it: it opens, `decision` says weak trailing; with
      `ignoreWeakOwnFixes: false` it does not.
- [ ] Ask with no answer: the opening message says the phone did not answer,
      and `decision.ask` records it.
- [ ] `newestOwnMinutes` in `defaults` and in a tracker entry accepts a
      positive number and rejects zero, negatives and non-numbers.
- [ ] Migration applies on a fresh database (the Postgres integration tests,
      where a database is available).
- [ ] Every CI step passes locally: the package builds in CI order through the
      server, `type-check:axi`, `check:skills`, `bun run test`.

## Risks / unknowns

- A stray own fix (the owner's phone reporting from a stale location of its
  own) now quiets fixes near it for `newestOwnMinutes`. A ping near a stray own
  fix is rare, and the window bounds it.

## Notes

## Follow-ups
