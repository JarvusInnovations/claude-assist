---
status: done
depends: [trackers-module]
specs:
  - specs/modules/trackers.md
issues: []
pr: 287
---

# Plan: Trackers store named fields and the reporter id, not the vendor payload

## Scope

`specs/modules/trackers.md` now says a provider hands over named fields: a
first-class `reportedBy` on each fix and a `details` object built from an
explicit allowlist. The module as shipped stores the whole vendor payload in
`trackers.fixes.raw` with one secret stripped. This plan brings it into line.

Out of scope: classifying a reporter id as the owner's or someone else's. The
log keeps the id; what it maps to is learned from real data first.

## Steps

1. Types and seam: `ProviderFix` gains `reportedBy` and `details`;
   `ProviderTracker.raw` goes away, and so does every `raw` parameter and field
   downstream (stores, poller, routes, types).
2. Tile provider: build `details` from the allowlist in the spec, set
   `reportedBy` from the last state's `client_uuid`, delete `stripSecrets`.
3. Migration `002`: add `reported_by TEXT`, backfill it and rewrite each row's
   payload down to the allowlisted keys from the existing `raw`, then rename
   the column to `details`. One statement per step, safe to run on a table
   that already holds fixes.
4. Stores: Postgres and in-memory write and read `reported_by` and `details`.
5. Routes: the fixes route serves `reported_by` and `details`; the tracker
   list's `last_fix` carries `reported_by`.
6. Tests and fixtures follow.

## Validation

- [x] `bun test` passes with no live database and no network.
- [x] A provider test feeds a payload with a key outside the allowlist and a
      secret, and asserts neither reaches `details`.
- [x] A provider test asserts `reportedBy` is the last state's `client_uuid`,
      and `null` when the vendor omits it.
- [x] The migration runs against a database that already has fixes: afterwards
      no row holds a key outside the allowlist and `reported_by` is filled
      where the old payload had the id.
- [x] The fixes route returns `reported_by` and `details`, and no test or
      route can reach a field named `raw`.
