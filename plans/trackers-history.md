---
status: done
depends: [trackers-map-and-stranger-ping]
specs:
  - specs/modules/trackers.md
issues: []
pr: 289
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

- [x] `bun test` passes with no live database and no network.
- [x] Tile history: a fixture in the measured shape maps to fixes with accuracy
      and no reporter; unsorted and duplicate entries come out sorted and
      distinct; a window that returns the cap is halved and asked again; an
      error message and its path label hold no tracker id.
- [x] The task: only watched trackers are asked; the first run asks 30 days and
      a later run asks from one hour before the cursor; a fix the poll stored
      keeps its reporter and `source: poll`; a failed tracker leaves its cursor
      alone and the others advance.
- [x] History raises nothing: no rule is evaluated and no notification is sent
      by the task; a history fix never opens, closes or anchors
      `stranger-ping`; an older history fix does not change the newest fix.
- [x] `TRACKERS_HISTORY_HOURS=0` schedules no history task.
- [x] Migration `004` runs on a database that already holds fixes.

## Notes

### How the boxes were proven

- `bun test`: `bun run test` from the root, as CI runs it (trackers 121 pass,
  the Postgres files skip without `TRACKERS_TEST_DATABASE_URL`; admin 29 pass),
  plus every CI build, `type-check:axi` and `check:skills`.
- Tile history: `src/providers/tile.test.ts`, "TileProvider.listHistory",
  over `fixtures/tile/location-history.json` (the measured shape, invented
  values): mapping, sort and dedupe, 3-day windows, halving at the cap against
  a fake vendor that drops the oldest past it, pacing, 402/403 as
  `unavailable`, and no tracker id in any error message or path label.
- The task: `src/history.test.ts`, "the history task".
- History raises nothing: `src/history.test.ts`, "history raises nothing" and
  "store: recordHistory"; `src/stranger-ping.test.ts`, "stranger-ping and
  history fixes".
- `TRACKERS_HISTORY_HOURS=0`: `src/routes.test.ts`, "configured boot: the
  history task".
- Migration 004: `src/migration-004.integration.test.ts`, run against a
  throwaway Postgres 18 container (10,000 fixes, 14 to 37 ms), with the 002
  and 003 integration files.
- The screen: viewed in a headless browser over invented `EXAMPLE` data
  served by the real routes over the in-memory store; history fixes hover as
  "... no reporter · from vendor history · ...".

### Decisions the spec left open

- The poll's report of a fix history stored first replaces it in place, so
  the reporter is not lost (spec wording added).
- The history heartbeat beats only on a run where every tracker answered;
  threshold four intervals (spec wording added).
- No rules file: the task is not scheduled (spec wording added).
- Where the vendor repeats a time, the most precise entry is kept.
- An entry whose `tile_uuid` is another tracker's is a `contract` error.
- A capped window is halved down to one minute; still capped there, the run
  keeps what it got and logs a warning.
