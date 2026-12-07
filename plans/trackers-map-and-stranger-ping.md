---
status: done
depends: [trackers-stored-fields]
specs:
  - specs/modules/trackers.md
issues: []
pr: 288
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
   movement, and `strangerPing: false`; the `missing` flag, which silences
   every other rule for its tracker. Rules file parsing and the `EXAMPLE_`
   file follow.
4. Estimate: the episode found by walking back from the newest fix
   (`clusterMeters`, `breakRun`, strays skipped, an own fix ends the walk), the
   weighted geometric median of the fixes used, as a pure function with tests,
   and its route returning the fixes used and skipped.
5. Routes: `reporter_class`, `watched`, `is_reporter`.
6. Admin UI: the Trackers screen, following the admin app's existing patterns
   for routing, data fetching and styling.

## Validation

- [x] `bun test` passes with no live database and no network.
- [x] Own reporters: a reporting device's fix teaches its reporter id; a fix
      stored earlier with that id then reads as `own`; no reporter reads as
      `unknown`.
- [x] `stranger-ping`: opens on an other fix beyond `jitterMeters` from the
      newest own fix and not within it; uses the oldest stored fix when there is
      no own fix; closes on an own fix; re-announces at `interrupt` only when a
      later other fix is beyond `jitterMeters` from the one last announced; is
      silent with `strangerPing: false`.
- [x] `missing`: each new fix is announced once at `interrupt`.
- [x] `missing` silences the rest: no `stale` opens for a missing tracker, a
      `stale` already open closes without a notice, and neither `left-zone`
      nor `stranger-ping` is evaluated for it.
- [x] Estimate: a scatter with one far outlier lands near the cluster; fewer
      than three fixes returns the newest with `basis: "newest"`; an own fix
      newer than the rest is the estimate.
- [x] Episode walk: a single stray is skipped; three misses in a row end the
      walk and older fixes are unused; an own fix ends the walk; two clusters
      well apart in time give the newer one. The route returns `used`,
      `skipped` and the ids of each.
- [x] Migration `003` runs on a database that already holds fixes and fills
      `own_reporters` from them.
- [x] The Trackers screen builds, and was looked at in a browser against seeded
      data at a phone width and a desktop width: list, one tracker's scatter
      with both colors and accuracy rings, used fixes solid and skipped or cut
      fixes hollow, the estimate marker, the time control, and the everything
      view.

## Notes

### Step 0: does the vendor serve location history? (2026-12-07, read-only research)

Read the open-source client this module's provider follows, `pytile`
(github.com/bachya/pytile, 2024.12.0, `pytile/tile.py`, its README and its
tests). No call was made to the vendor.

- **Yes, an endpoint exists.** `Tile.async_history(start, end)` sends
  `GET tiles/location/history/{tile_uuid}` with query `aggregation=False`,
  `start_ts` and `end_ts` in epoch milliseconds, on the same session cookie and
  application headers as the tracker list. Nothing else is needed from a
  client that can already list trackers.
- **It is a paid feature.** The pytile README files it under "Getting Premium
  Tile's History" and marks it "Tile Premium Required: Yes". So an ordinary
  (free) account should not expect it to answer with data; what it answers
  without a subscription is not documented in the client.
- **Its shape is barely known.** The only fixture in pytile's tests is
  `{"result": {"complete_history": "Y", "location_updates": []}}`: an empty
  list, so the fields of one entry are not on record anywhere open. pytile
  returns the raw dict and parses nothing.
- No other maintained open-source Tile client turned up that does more with
  it; Home Assistant's Tile integration uses pytile and does not call history.

So using it would need a Premium subscription, one recorded call to learn an
entry's shape, and an allowlist like the one for the tracker detail. The spec
keeps it out of scope ("Vendor history endpoints are deliberately not used"),
and nothing here changes that: the module's own log plus the estimate gives the
scatter without it.


### How the boxes were proven

- `bun test`: `packages/trackers` (the integration files skip without
  `TRACKERS_TEST_DATABASE_URL`) and `apps/admin`, run as CI runs them.
- Own reporters: `src/own-reporters.test.ts`; Tile's `PHONE` mapping in
  `src/providers/tile.test.ts`.
- `stranger-ping` and `missing`: `src/stranger-ping.test.ts`.
- Estimate and the episode walk: `src/estimate.test.ts`, and the route in
  `src/routes.test.ts`.
- Migration 003: `src/migration-003.integration.test.ts`, run against a
  throwaway Postgres 18 container (10,000 fixes, about 150 ms).
- The screen: built, then viewed in a headless browser at 390 px and 1440 px
  over invented `EXAMPLE` data around 0,0, served by the real routes over the
  in-memory store. The view logic is tested in
  `apps/admin/src/lib/trackers-view.test.ts`.
