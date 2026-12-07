---
status: in-progress
depends: [trackers-map-and-stranger-ping]
specs:
  - specs/modules/trackers.md
issues: []
---

# Plan: Trackers fill gaps from vendor history

## Scope

"Filling gaps from vendor history" in `specs/modules/trackers.md`: the optional
provider method, Tile's implementation, the `trackers:history` task with its
cursor and first-run backfill, and `source` on a fix.

What is known about the vendor call was measured on a live paid account and is
written in the spec. The step 0 note in `plans/trackers-map-and-stranger-ping.md`
has the path and parameters.

## Steps

1. Migration `004`: `fixes.source` (existing rows are `poll`),
   `trackers.history_synced_through`.
2. Provider seam: optional `listHistory`. Tile: the history call inside the
   existing session, windows of 3 days, halving at the cap, sort, dedupe, and a
   path label that never carries the tracker's id into an error or a log line.
3. Stores: insert history fixes with conflict-skip, keep the newest-fix
   denormalization right, read and write the cursor.
4. The history task: watched trackers only, cursor with one hour of overlap,
   30 days on first run, own heartbeat, no rules, no notifications.
   `TRACKERS_HISTORY_HOURS` through the host config.
5. Routes and the admin screen: a fix carries `source`; the map's hover text
   says when a fix came from history.

## Validation

- [ ] `bun test` passes with no live database and no network.
- [ ] Tile history: a fixture in the measured shape maps to fixes with accuracy
      and no reporter; unsorted and duplicate entries come out sorted and
      distinct; a window that returns the cap is halved and asked again; an
      error message and its path label hold no tracker id.
- [ ] The task: only watched trackers are asked; the first run asks 30 days and
      a later run asks from one hour before the cursor; a fix the poll stored
      keeps its reporter and `source: poll`; a failed tracker leaves its cursor
      alone and the others advance.
- [ ] History raises nothing: no rule is evaluated and no notification is sent
      by the task; a history fix never opens, closes or anchors
      `stranger-ping`; an older history fix does not change the newest fix.
- [ ] `TRACKERS_HISTORY_HOURS=0` schedules no history task.
- [ ] Migration `004` runs on a database that already holds fixes.
