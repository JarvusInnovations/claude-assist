---
status: done
depends: [trackers-stranger-ping-median-anchor]
specs:
  - specs/modules/trackers.md
issues: []
pr: 292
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

- [x] `bun test` in `packages/trackers` passes with no live database and no
      network.
- [x] Helper: strong, strong, strong, then a weak fix within 30 minutes is weak
      trailing; the same rssi two hours apart is not; a weak fix with no earlier
      own fix is not; one after equally weak fixes is not; a missing or null
      rssi is not; overridden thresholds are honored.
- [x] Anchor: five clustered strong own fixes, a weak own fix 100 m off as the
      newest, then a stranger 30 m from the cluster: nothing opens, with the
      defaults and with `anchorFixes: 1`, and the anchor is the cluster. With
      `ignoreWeakOwnFixes: false` and `anchorFixes: 1` it opens.
- [x] Anchor fallback: one own fix, and own fixes with no rssi, behave as before.
- [x] Estimate: a weak trailing own fix away from the cluster is skipped and
      listed in `skipped_fix_ids` and `weak_fix_ids`; with the setting off it is
      not skipped.
- [x] The four settings in `defaults` and in a tracker entry accept valid values
      and reject the wrong sign, zero where positive is required, non-numbers
      and non-booleans.
- [x] Every CI step for the package passes locally: the package build, the
      server build, `type-check:axi`, `check:skills`, `bun run test`.

## Notes

### How the boxes were proven

- `bun test` in `packages/trackers`: 154 pass, the Postgres files skipping
  without `TRACKERS_TEST_DATABASE_URL`.
- Helper: `src/weak-fix.test.ts`. Anchor, its fallback and `pickAnchorFixes`:
  `src/stranger-ping.test.ts`. Estimate: `src/estimate.test.ts`, and the
  route's settings from the rules (defaults and per tracker) in
  `src/routes.test.ts`. Settings validation: `src/rules.test.ts`.
- CI steps, one at a time: every package build in CI order through the server
  build, `type-check:axi`, `check:skills`, and `bun run test` from the root.
  Every package passed except one kitchen `beforeEach` in
  `src/services/mealbank.test.ts`, which timed out at 5 s on the machine it ran
  on, as it did for #291. Nothing in kitchen changed here.

### Decisions

- The helper lives in `src/weak-fix.ts`, pure, with a list form
  (`weakTrailingOwnFixIds`) for the estimate.
- The anchor reads `max(anchorFixes, min(anchorFixes * 3 + 3, 100))` own fixes
  when the behavior is on, so even `anchorFixes: 1` has earlier fixes to judge
  the newest against. A fix near the end of what was read may lack its earlier
  fixes and is then kept, which errs toward the old behavior.
- In the estimate a weak trailing fix is judged against the own fixes in the
  same window (`since`, newest 500). It joins a pending run of strays without
  counting toward `breakRun`, so it is skipped when the run is followed by a fit
  and cut when the run reaches `breakRun`, the same as the strays beside it.
- `weak_fix_ids` is new on the estimate, a subset of `skipped_fix_ids`; no
  existing field changes meaning. `newest_fix_at` stays the window's newest fix,
  and `basis`, the point and `half_radius_meters` for a one-fix answer come from
  the fix the walk started from. The admin UI is untouched: it treats these as
  skipped already.
- `estimateLocation` takes the settings as an optional `weak`; absent is off,
  so callers without rules keep the old walk. The route always passes them.
- `EXAMPLE_rules.json` gains the four defaults, as it did `anchorFixes`.
- Existing tests changed: two in `src/rules.test.ts` that spell out every
  default (`remindHours 0 disables reminders`, `parses the shipped example`)
  gained the four new keys. No other existing test changed.
