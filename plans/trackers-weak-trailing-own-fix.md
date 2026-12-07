---
status: in-progress
depends: [trackers-stranger-ping-median-anchor]
specs:
  - specs/modules/trackers.md
issues: []
---

# Plan: Ignore weak trailing own fixes for the anchor and the estimate

## Scope

The **weak trailing** own fix in `specs/modules/trackers.md` ("Whose phone
reported it"), and its two uses: the `stranger-ping` anchor leaves it out, and
the estimate's walk skips it like a stray. The settings `ignoreWeakOwnFixes`,
`weakRssi`, `weakDropDb` and `weakWindowMinutes`.

The problem it fixes: a fix's position is the reporting phone's, not the
tracker's. When an owner walks away from a tracker that stays put, the owner's
phone hears one last faint advertisement and reports the tracker at the
phone's new position, with a small accuracy radius. That fix becomes the newest
own fix. With a small `anchorFixes` it moves the stranger-ping anchor (the
median of #291 does not help when it takes one or two fixes), and in the
estimate an own fix ends the walk, so the map estimate jumps to where the owner
went.

Out of scope, unchanged: `missing`, `stale`, `left-zone`, `jitterMeters`,
re-announce, history import, storage. A weak trailing own fix still closes
`stranger-ping`. No migration: `advertised_rssi` is already in `details`.

## Steps

1. Spec: define a weak trailing own fix and its settings; the anchor leaves it
   out with a fallback; the walk skips it; `weak_fix_ids` in the estimate.
2. A pure, exported helper `isWeakTrailingOwnFix(fix, earlierOwnFixes, opts)`
   and a list form that judges each fix against the ones before it.
3. Rules: the four settings in `defaults` and per tracker, validated in
   `rules-file.ts`; the `EXAMPLE_` file follows, as it did for `anchorFixes`.
4. Conditions: fetch a larger window of own fixes, drop the weak trailing ones,
   take the newest `anchorFixes`; with none left, fall back to the unfiltered
   newest `anchorFixes`.
5. Estimate: skip weak trailing own fixes in the walk; the route passes the
   settings the same way it passes `clusterMeters` and `breakRun`.

## Validation

- [ ] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [ ] Helper: strong, strong, strong, then a weak fix within 30 minutes is weak
      trailing; the same rssi two hours apart is not; a weak fix with no earlier
      own fix is not; one after equally weak fixes is not; a missing or null
      rssi is not; overridden thresholds are honored.
- [ ] Anchor: five clustered strong own fixes, a weak own fix 100 m off as the
      newest, then a stranger 30 m from the cluster: nothing opens, with the
      defaults and with `anchorFixes: 1`, and the anchor is the cluster. With
      `ignoreWeakOwnFixes: false` and `anchorFixes: 1` it opens.
- [ ] Anchor fallback: one own fix, and own fixes with no rssi, behave as before.
- [ ] Estimate: a weak trailing own fix away from the cluster is skipped and
      listed in `skipped_fix_ids` and `weak_fix_ids`; with the setting off it is
      not skipped.
- [ ] The four settings in `defaults` and in a tracker entry accept valid values
      and reject the wrong sign, zero where positive is required, non-numbers
      and non-booleans.
- [ ] Every CI step for the package passes locally: the package build, the
      server build, `type-check:axi`, `check:skills`, `bun run test`.

## Notes
