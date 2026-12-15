---
status: in-progress
depends: [trackers-weak-trailing-own-fix]
specs:
  - specs/modules/trackers.md
issues: []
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

- [ ] Moving rule: a parked tracker with other fixes scattered within their
      bounds is not moving; one stray far fix is not moving; a steady drive is
      moving; a newest fix older than 15 minutes is not moving; an implausible
      jump (over 70 m/s) is not moving; a weak trailing own fix walking away
      does not make a parked tracker moving.
- [ ] Speed: displacement over the speed window when no own speed; mean of own
      phone speeds when present; an other fix's speed never used. Heading
      matches the direction of travel.
- [ ] Fade: opacity 1 at age 0, 0.5 at 30 minutes, 0 at and beyond an hour;
      each segment's opacity comes from its own older fix, so segments of one
      trail differ and each falls as the clock advances.
- [ ] Route: `GET /trackers/motion` answers every tracker with a fix in the
      last hour in one call, reads the ceiling from the rules, and leaves out
      trackers with none.
- [ ] Store: `recentFixes` in the memory store (unit) and Postgres
      (integration, against a throwaway container).
- [ ] Every CI step passes locally, and the admin build; the admin
      type-check adds no error of its own (it has errors on `main` already).
- [ ] Visual QA in a headless browser against synthetic data: a moving and a
      stationary tracker, screenshots taken.

## Risks / unknowns

- **A concurrent branch on the bound** may change `fixBoundMeters`; this plan
  only calls it, so a signature change is a one-line follow-up.
- **Sparse fixes**: a tracker heard rarely may never get two fixes in 15
  minutes and so never read as moving. That errs toward "no trail".

## Notes

## Follow-ups
