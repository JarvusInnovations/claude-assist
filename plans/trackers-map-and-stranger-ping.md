---
status: in-progress
depends: [trackers-stored-fields]
specs:
  - specs/modules/trackers.md
issues: []
---

# Plan: Trackers tell own fixes from strangers', alarm on a stranger's ping, and draw the scatter

## Scope

The parts of `specs/modules/trackers.md` added with this plan: "Whose phone
reported it", the `stranger-ping` rule and the `missing` flag, "Where it
probably is", and "The map screen".

Out of scope: the vendor's history endpoint. Step 0 only finds out whether one
exists and what it would take, and writes the answer under Notes.

## Steps

0. Research, no code: does the vendor serve past fixes for a tracker to the
   account this client logs in as? Read the open-source clients. Record what was
   found, and do not call the vendor.
1. Provider seam: `isReporter` on `ProviderTracker`; Tile sets it for kind
   `PHONE`. Migration `003`: `trackers.is_reporter`, `trackers.own_reporters`,
   and a backfill of own reporters from fixes already stored.
2. Stores and poller: learn own reporters as fixes arrive; classify at read.
3. Rules: `stranger-ping` with its anchor, `jitterMeters`, re-announce on
   movement, and `strangerPing: false`; the `missing` flag. Rules file parsing
   and the `EXAMPLE_` file follow.
4. Estimate: the weighted geometric median over the episode, as a pure function
   with tests, and its route.
5. Routes: `reporter_class`, `watched`, `is_reporter`.
6. Admin UI: the Trackers screen, following the admin app's existing patterns
   for routing, data fetching and styling.

## Validation

- [ ] `bun test` passes with no live database and no network.
- [ ] Own reporters: a reporting device's fix teaches its reporter id; a fix
      stored earlier with that id then reads as `own`; no reporter reads as
      `unknown`.
- [ ] `stranger-ping`: opens on an other fix beyond `jitterMeters` from the
      newest own fix and not within it; uses the oldest stored fix when there is
      no own fix; closes on an own fix; re-announces at `interrupt` only when a
      later other fix is beyond `jitterMeters` from the one last announced; is
      silent with `strangerPing: false`.
- [ ] `missing`: each new fix is announced once at `interrupt`.
- [ ] Estimate: a scatter with one far outlier lands near the cluster; fewer
      than three fixes returns the newest with `basis: "newest"`; an own fix
      newer than the rest is the estimate.
- [ ] Migration `003` runs on a database that already holds fixes and fills
      `own_reporters` from them.
- [ ] The Trackers screen builds, and was looked at in a browser against seeded
      data at a phone width and a desktop width: list, one tracker's scatter
      with both colors and accuracy rings, the estimate marker, the time
      control, and the everything view.
