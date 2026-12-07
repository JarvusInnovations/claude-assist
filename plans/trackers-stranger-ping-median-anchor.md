---
status: in-progress
depends: [trackers-map-and-stranger-ping, trackers-history]
specs:
  - specs/modules/trackers.md
issues: []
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

- [ ] `bun test` passes with no live database and no network.
- [ ] Five own fixes at one point, a stray own fix 100 m off as the newest, then
      an other fix 30 m from the cluster: no `stranger-ping` with the defaults;
      with `anchorFixes: 1` it opens, as it did before.
- [ ] A real move: five own fixes at a far point as the newest five, then an
      other fix 300 m from them: opens.
- [ ] One, two and four own fixes give the right median; even counts average the
      middle two.
- [ ] `anchorFixes` in `defaults` and in a tracker entry accepts a positive whole
      number and rejects 0, negatives, fractions and non-numbers.
- [ ] Every CI step passes locally: each package build, `type-check:axi`,
      `check:skills`, `bun run test`.
