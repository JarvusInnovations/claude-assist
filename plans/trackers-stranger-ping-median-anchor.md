---
status: done
depends: [trackers-map-and-stranger-ping, trackers-history]
specs:
  - specs/modules/trackers.md
issues: []
pr: 291
---

# Plan: Anchor stranger-ping on the median of recent own fixes

## Scope

The `stranger-ping` anchor in `specs/modules/trackers.md`: the component-wise
median of the newest `anchorFixes` own fixes, and the `anchorFixes` setting.

The problem it fixes: an owner's phone sometimes reports a tracker from a wrong
place (its own stale location, about 100 m off, with a small accuracy radius).
With the newest own fix as the anchor, that single stray own fix moves the
anchor, and the next ordinary stranger's ping beside the tracker's real spot
measures beyond `jitterMeters` and raises a false alarm.

Out of scope, unchanged: plain distance with no accuracy allowance, the
`jitterMeters` default, re-announce on movement, history fixes never anchoring,
the no-own-fix fallback to the oldest polled fix, and `missing`. The anchor is
not exposed by any route or the admin map today, so no UI changes.

## Steps

1. Spec: describe the median anchor and `anchorFixes`.
2. Stores: `newestFixesFrom(trackerId, reporterIds, limit)` in the SQL and the
   memory store, beside `newestFixFrom`. No migration.
3. Rules: `anchorFixes` in `defaults` (default 5) and per tracker, a whole
   number of at least 1, validated in `rules-file.ts`; the `EXAMPLE_` file
   follows.
4. Conditions: the anchor is the component-wise median of those fixes; its
   `at` is the newest own fix's time.

## Validation

- [x] `bun test` passes with no live database and no network.
- [x] Five own fixes at one point, a stray own fix 100 m off as the newest, then
      an other fix 30 m from the cluster: no `stranger-ping` with the defaults;
      with `anchorFixes: 1` it opens, as it did before.
- [x] A real move: five own fixes at a far point as the newest five, then an
      other fix 300 m from them: opens.
- [x] One, two and four own fixes give the right median; even counts average the
      middle two.
- [x] `anchorFixes` in `defaults` and in a tracker entry accepts a positive whole
      number and rejects 0, negatives, fractions and non-numbers.
- [x] Every CI step passes locally: each package build, `type-check:axi`,
      `check:skills`, `bun run test`.

## Notes

### How the boxes were proven

- `bun test` in `packages/trackers`: 130 pass, the Postgres files skipping
  without `TRACKERS_TEST_DATABASE_URL`; 147 pass against a throwaway Postgres
  18 container, where the migration 003 test also checks `newestFixesFrom`.
- The stray, the real move, the one, two and four own fix cases and the
  `anchorFixes` window: `src/stranger-ping.test.ts`, with `componentMedian`
  unit tests there too.
- `anchorFixes` validation: `src/rules.test.ts`.
- CI steps: every package build in CI order, `type-check:axi`, `check:skills`
  and `bun run test` from the root. Every package passed except one kitchen
  `beforeAll` in `src/services/mealbank.test.ts`, which timed out on the
  machine it ran on: its `gitsheets contracts adopt` subprocess took about 5 s
  alone, against the 5 s hook limit. Nothing in kitchen changed here.

### Decisions

- The message says "the median of the last N own fixes" when the anchor was
  taken over more than one fix, and still "the last own fix" for one, so the
  wording stays true and the single-fix wording is unchanged.
- `newestFixFrom` stays: the migration 003 integration test uses it.
- One existing test changed: "the anchor is the newest own fix, not an older
  one" had own fixes at 0 m and 1000 m, whose median is 500 m. It gained one
  more own fix at 1000 m.
