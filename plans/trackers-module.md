---
status: planned
depends: []
specs:
  - specs/modules/trackers.md
issues: []
---

# Plan: Trackers module — poll, log and alert on Bluetooth tracker fixes

## Scope

The whole of `specs/modules/trackers.md` with its first provider: a new
`packages/trackers` plugin that polls the vendor cloud on a schedule, stores
every distinct fix, evaluates the `stale` and `left-zone` rules after each
successful poll, and notifies on transitions.

Out of scope: the vendor history endpoint, any write to the vendor (ring, mark
lost), a map UI, an AXI CLI (add when an agent needs more than the HTTP routes),
and the local Bluetooth presence provider.

## Implements

- **§ Providers** — the `TrackerProvider` seam, typed errors, the fetch client.
- **§ The poll** — the task, new-fix-only inserts, the failed-poll rule.
- **§ Rules and alerts** — conditions, transitions, reminders, bodies.
- **§ Storage**, **§ Configuration**, **§ HTTP surface**.

## Approach

1. **Confirm the contract before writing the client.** With the operator's
   account, on the operator's machine, make the three calls by hand (register a
   client, open a session, list trackers with state) and save one redacted
   response per call as a test fixture. The API is undocumented, so the fixtures
   are the contract the client is written against. No account data in the
   repo: ids, names, coordinates and tokens in fixtures are replaced.
2. **Package skeleton**: `packages/trackers` as a `createPlugin()` plugin, added
   to the workspace, the `.dockerignore` whitelist and the Dockerfile, and
   registered in the host after notify.
3. **Migration `001-trackers.sql`**: the four tables in the spec.
4. **Provider**: `src/providers/tile.ts`, native `fetch` with `fetchImpl`,
   stable client id from `trackers.provider_state`, in-memory session with one
   re-login on rejection, timestamp normalization, typed errors.
5. **Store**: `src/store.ts` (Postgres) and `src/memory-store.ts` (tests).
6. **Poller**: `src/poller.ts`, one pass as the spec's five steps, heartbeat on
   success only.
7. **Rules**: `src/rules.ts` pure functions (haversine distance, zone test with
   accuracy, staleness), `src/conditions.ts` for open, remind and close, and
   `src/rules-file.ts` for the instance file with reload on change.
8. **Routes**: `src/routes.ts`, the three reads.
9. **Config**: the `TRACKERS_*` block in the host env schema and `.env.example`,
   plus the `EXAMPLE_` rules file.

## Validation

- [ ] `bun test` passes with no live database and no network.
- [ ] Provider tests: fixtures parse; seconds and milliseconds both normalize;
      a rejected session re-logs in once, then raises `unauthenticated`; a
      changed shape raises `contract`.
- [ ] Poller tests: a repeated fix inserts nothing; a new fix inserts one row;
      a failed poll writes nothing, evaluates no rule and does not beat.
- [ ] Rule tests: `stale` opens at the threshold and closes on a new fix;
      `left-zone` does not open inside `radius + accuracy`; a transition
      notifies once; a reminder fires after `remindHours` at `notice`.
- [ ] Unconfigured boot: routes register, nothing is scheduled, one log line.
- [ ] On a live instance: the poll task appears in `GET /api/scheduler/tasks`,
      trackers and fixes appear after one run, the heartbeat is registered, and
      a forced stale threshold produces one notification.

## Risks

- **The vendor changes or blocks the API.** Accepted. It surfaces as a failed
  poll and a stale heartbeat, never as a false "tracker is quiet".
- **Noisy staleness.** Thresholds are per tracker and reminders are capped at
  one a day. Tune in the instance file after a week of real data.
