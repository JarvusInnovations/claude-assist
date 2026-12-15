---
status: done
depends: [trackers-weak-trailing-own-fix]
specs:
  - specs/modules/trackers.md
issues: []
pr: 301
---

# Plan: Directional, fading trails and a speed pill for moving trackers

## Scope

"Moving, and its trail" in `specs/modules/trackers.md`, the motion route in
its HTTP surface, and the trail bullet of "The map screen": a pure motion
module, one store read for the last hour of every tracker's fixes,
`GET /trackers/motion`, and the admin map drawing a trail whose segments fade
on their own, chevrons, a heading arrow and a speed pill.

Out of scope, unchanged: the bound, the anchor, conditions, weak trailing
fixes (only imported), the estimate, alerts, storage. No migration: the read
rides the existing `(tracker_id, fix_at)` unique index.

## Implements

- `specs/modules/trackers.md`, "Moving, and its trail": the fixes considered,
  the apart test, the moving rule with its two-fix corroboration, speed
  (own phone's `speed` or displacement), heading, trail.
- Same spec, "HTTP surface": `GET /trackers/motion`.
- Same spec, "The map screen": the trail, per-segment fade on a timer,
  chevrons, widening line, heading arrow, mph pill.

## Approach

1. Spec first (this commit's sibling).
2. `packages/trackers/src/motion.ts`: pure `trackerMotion(fixes, now, opts)`
   reusing `fixBoundMeters`, `haversineMeters` and `weakTrailingOwnFixIds`;
   plus `initialBearingDegrees`.
3. Store: `recentFixes(since, perTrackerLimit)`, a LATERAL read over
   `trackers.trackers` so each tracker uses its own index range; the memory
   store mirrors it.
4. Route `GET /trackers/motion`, settings per tracker from the rules
   (`ceilingFor`, `weakFixSettings`).
5. Admin: types and API client; `lib/trackers-trail.ts` (segment opacity,
   segments, mph, pill text); `TrackerMap` takes `trails` and `now` and draws
   them in their own layer group, refitting the view only when a trail
   first appears; the page fetches
   motion every minute and ticks a clock every 15 seconds.

## Validation

- [x] Moving rule: a parked tracker with other fixes scattered within their
      bounds is not moving; one stray far fix is not moving; a steady drive is
      moving; a newest fix older than 15 minutes is not moving; an implausible
      jump (over 70 m/s) is not moving; a weak trailing own fix walking away
      does not make a parked tracker moving.
- [x] Speed: displacement over the speed window when no own speed; mean of own
      phone speeds when present; an other fix's speed never used. Heading
      matches the direction of travel.
- [x] Fade: opacity 1 at age 0, 0.5 at 30 minutes, 0 at and beyond an hour;
      each segment's opacity comes from its own older fix, so segments of one
      trail differ and each falls as the clock advances.
- [x] Route: `GET /trackers/motion` answers every tracker with a fix in the
      last hour in one call, reads the ceiling from the rules, and leaves out
      trackers with none.
- [x] Store: `recentFixes` in the memory store (unit) and Postgres
      (integration, against a throwaway container).
- [x] Every CI step passes locally, and the admin build; the admin
      type-check adds no error of its own (it has errors on `main` already).
- [x] Visual QA in a headless browser against synthetic data: a moving and a
      stationary tracker, screenshots taken.

## Risks / unknowns

- **A concurrent branch on the bound** may change `fixBoundMeters`; this plan
  only calls it, so a signature change is a one-line follow-up.
- **Sparse fixes**: a tracker heard rarely may never get two fixes in 15
  minutes and so never read as moving. That errs toward "no trail".

## Notes

### How the boxes were proven

- Moving rule, speed, heading: `packages/trackers/src/motion.test.ts` (20
  tests, synthetic open-ocean coordinates).
- Route: `packages/trackers/src/routes.test.ts`, "GET /trackers/motion".
- Store: the memory store through the route tests; Postgres through
  `src/recent-fixes.integration.test.ts`, run against a throwaway
  `postgres:18` container along with every other trackers integration file
  (all pass); it self-skips in CI like its siblings.
- Fade and per-segment ageing: `apps/admin/src/lib/trackers-trail.test.ts`.
  The admin app has no DOM test setup (its tests are pure `lib/` tests), so
  `TrackerMap` itself was checked in the browser instead: in a headless
  session against a synthetic mock API, the line opacities fell by 0.0042
  (15 s / 1 h) between two ticks with no refetch; the stationary tracker drew
  no trail, arrow, chevron or pill; the trail, chevrons and pill were checked
  on desktop and phone widths and in the everything view.
- CI steps run locally in order: every package build through the server,
  `type-check:axi`, `check:skills`, `bun run test` (every package exits 0).
  The admin `type-check` reports three errors, all in files this plan does not
  touch (`src/api/client.ts`, `src/pages/EmailDetailPage.tsx`), and none in
  its own; `bun run build` in the admin app succeeds.

### Decisions

- **Moving versus scatter.** Two fixes are apart when their bound circles
  (the stranger-ping bound, with the tracker's ceiling) do not touch, they are
  at most 15 minutes apart, and the implied speed is at most 70 m/s. Moving
  needs the newest fix fresh (15 minutes) and two fixes apart from one earlier
  fix, so one stray report never makes a trail. Weak trailing own fixes are
  left out first, so an owner walking away from a parked thing is not it
  moving.
- **Speed.** Own-phone `speed` (mean over the speed window) when present,
  else straight-line displacement over the 15 minutes before the newest fix.
  A stranger's phone speed is never used.
- **Segment age** is its older fix's age, so a segment reaches zero exactly
  when its older point drops out at one hour, with no pop.
- **View.** Found in visual QA: the single-tracker view fits the estimate's
  used fixes, which for a moving thing is one fix at the head, leaving the
  trail off screen. The view now widens to a trail when the trail first
  appears and never on a tick or refetch. The pill sits above the arrow
  because the everything view's name label sits to its right. Both are
  amended into the spec in their own commit.
- `bound.ts`, `conditions.ts` and `weak-fix.ts` are imported, not edited.

## Follow-ups

- None. Open questions for the owner (colors, the 15-minute constants, trail
  length) are in the PR body; none blocks this plan.
