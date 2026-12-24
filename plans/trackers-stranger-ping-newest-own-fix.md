---
status: done
depends: [trackers-stranger-ping-with-owner, trackers-weak-trailing-own-fix]
specs:
  - specs/modules/trackers.md
issues: []
pr: 302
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

- [x] Spec change merged with the code, in this one PR.
- [x] Stale median, synthetic coordinates: three own fixes at an old place,
      the two newest own fixes 500 m away, a strong other fix a meter from
      those two 22 minutes later: no condition opens and no phone is asked.
- [x] Theft: the same anchor and newest own fix, a stranger's fix 500 m from
      both: it opens, and its `decision` names the newest own fix and the
      distance it failed.
- [x] Stale newest own fix: the newest own fix older than `newestOwnMinutes`
      before the fix: it opens, `decision` says too old; with
      `newestOwnMinutes` raised it does not.
- [x] Weak newest own fix: a weak trailing own fix at the new place and the
      stranger's fix beside it: it opens, the test passes over the weak fix to
      the newest one that is not (`decision.newest_own.passed_over_weak: 1`);
      with `ignoreWeakOwnFixes: false` it does not open. With every own fix
      read weak trailing, none counts (`reason: weak-trailing`).
- [x] Ask with no answer: the opening message says the phone did not answer,
      and `decision.ask` records it.
- [x] `newestOwnMinutes` in `defaults` and in a tracker entry accepts a
      positive number and rejects zero, negatives and non-numbers.
- [x] Migration applies on a fresh database (the Postgres integration tests,
      where a database is available).
- [x] Every CI step passes locally: the package builds in CI order through the
      server, `type-check:axi`, `check:skills`, `bun run test`.

## Risks / unknowns

- A stray own fix (the owner's phone reporting from a stale location of its
  own) now quiets fixes near it for `newestOwnMinutes`. A ping near a stray own
  fix is rare, and the window bounds it.

## Notes

### How the boxes were proven

- `src/newest-own-fix.test.ts`: the moved-with-owner, theft, away-from-both,
  too-old, weak trailing and never-closes cases through the engine, and the
  pure helpers (`newestCountedOwnFix`, `newestOwnTest`) for no own fix, every
  own fix weak trailing, and accuracy not read.
- `src/location-asks.test.ts`: the no-answer line and `decision.ask`; an
  answered ask opens without the line.
- `src/rules.test.ts`: `newestOwnMinutes` parsing; the two tests that spell
  out every default gained it.
- `src/migration-006.integration.test.ts`, with the other Postgres files,
  against a throwaway Postgres 16: 315 pass in the package. CI does not set
  `TRACKERS_TEST_DATABASE_URL`, so there they skip.
- CI steps one at a time: every package build in CI order through the server,
  `type-check:axi`, `check:skills`, `bun run test` from the root: all pass.

### Decisions

- The test runs after the anchor test and before the with-owner test, so a
  fix it keeps quiet asks no phone and costs no hold.
- O is the own fix read for the anchor (up to `anchorFetchCount`), so it is
  the same set the anchor judges weak fixes against.
- The age is `F.fix_at - O.fix_at`; an own fix after F (not possible while F
  is the newest fix) would count.
- `askFirst` now returns its verdict with an `AskOutcome`; the re-announce
  path ignores the outcome. The no-answer line reads the condition's
  `decision`, so a retried opening notification still carries it.
- `migration-005.integration.test.ts` asserted 005 was the last migration;
  it now asserts 005 was applied.

## Follow-ups

- None. The admin UI does not show `decision`; the API returns it.
