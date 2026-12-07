# Module: Trackers

A location log for the owner's Bluetooth trackers, kept in the instance's own
database, with alerts on conditions the vendor's app does not raise: a tracker
that has gone quiet, and a tracker that has left a place it should be.

The module polls a tracker vendor's cloud for the latest fix of each tracker,
stores every new fix, and evaluates a small set of rules after each poll. Which
trackers exist, where "home" is, and which rules apply are instance data. No
tracker, place or account is committed here.

## Why poll and keep our own log

A vendor app shows the last known location and little else. It does not say
"this tracker last reported nine days ago", and by the time the owner looks, the
one fix it shows may be the only evidence left. A log the instance owns answers
both problems: the history is there whether or not the vendor sells one, and the
absence of a new fix is a fact the instance can alert on.

Vendor history endpoints are deliberately not used, even where a subscription
offers one. Their window is short, their shape is undocumented, and a log built
from our own polls needs neither.

## What a fix is, and what it is not

A tracker has no radio of its own beyond Bluetooth. It reports only when a phone
running the vendor's app passes within range, the owner's or a stranger's. So:

- **A fix is where some phone was when it heard the tracker**, with that phone's
  accuracy plus Bluetooth range. It is not where the tracker is now.
- **No new fix has several causes**: a dead battery, a quiet street, the owner's
  phone not reporting in the background, or theft. The module can say a tracker
  went quiet. It can never say why.

Every alert the module sends carries this honestly: the time of the last fix,
its age, and its accuracy. Never "stolen", never "safe".

## Providers

The vendor sits behind one seam, so a second vendor, or a local Bluetooth
listener that reports presence directly, is a new provider and not a new module.

```ts
interface TrackerProvider {
  readonly id: string                       // e.g. "tile"
  listTrackers(): Promise<ProviderTracker[]>
}

interface ProviderTracker {
  providerTrackerId: string
  name: string
  kind: string | null
  lastFix: {
    at: Date            // the vendor's fix time, never the poll time
    latitude: number
    longitude: number
    accuracyMeters: number | null
    reportedBy: string | null   // the vendor's id for the device that reported this fix
    details: Record<string, unknown>   // the provider's allowlisted extras, see below
  } | null              // null when the vendor returned no state for it
}
```

**A provider hands over named fields, never the vendor payload.** The payload
carries things the log has no use for and should not hold: per-tracker secrets,
account ids, serial numbers, image links. So each provider builds `details` from
an explicit allowlist of keys, and a key the allowlist does not name is dropped.
A new vendor field is stored only after someone adds it to the list. Nothing
downstream of the provider ever sees the whole payload.

`reportedBy` is first class because it answers a question the log exists for:
whether a fix came from the owner's own phone or from a stranger's phone passing
by. The module stores the id as the vendor gives it and does not classify it.

A provider throws one of three typed errors, and the poller treats them
differently: `unauthenticated` (credentials rejected), `unavailable` (network,
5xx, timeout) and `contract` (the response no longer has the expected shape).

### The first provider: Tile

A native `fetch` client with an injectable `fetchImpl`, like the module's
siblings. No SDK and no second runtime: the open-source clients for this API are
small, and the calls needed are a client registration, a session login with
email and password, and the tracker list with last state.

- The API is **unofficial and undocumented**. The client sends the same
  application headers the long-lived open-source clients send. A change on the
  vendor's side surfaces as a `contract` or `unauthenticated` error, which is
  why the failure path below matters more than the happy path.
- The vendor's terms restrict automated access. The module polls one account, at
  a low rate, for the account owner's own trackers. An operator enables it
  knowing that.
- **One stable client id per instance.** The client id is generated once and
  stored, never minted per boot, so the account does not accumulate clients.
- The session is held in memory and renewed on expiry or on the first
  `unauthenticated` response. A second consecutive rejection is a real failure.
- Timestamps are normalized on the way in: the vendor has mixed epoch seconds
  and milliseconds, so a value below 1e12 is read as seconds. Times are stored
  in UTC.
- `reportedBy` is the last state's `client_uuid`.
- The `details` allowlist, all from the last state: `owned`, `connection_state`,
  `lost_timestamp`, `battery_level`, `altitude`, `v_accuracy`, `raw_h_accuracy`,
  `speed`, `speed_accuracy`, `course`, `course_accuracy`, `advertised_rssi`,
  `client_rssi`, `discovery_timestamp`, `connection_event_timestamp` and
  `last_owner_update`, plus the tracker's own `battery_status`. Keys are flat,
  under the vendor's names, and a listed key the vendor omits or sends as null
  is left out. Everything else in the payload is dropped, including `auth_key`,
  `owner_user_uuid`, `serial_number` and the image links.
- The vendor's `lost` and battery fields are stored in `details` and **never used
  in a rule**: `lost` reads true whenever the vendor omits state, and battery
  values have been wrong for years.

## The poll

One scheduler task, `trackers:poll`, on a cron derived from `pollMinutes`
(default 5), under the scheduler's usual advisory lock.

1. Call `listTrackers()` on each configured provider.
2. Upsert each tracker (`trackers.trackers`), keeping `last_polled_at`.
3. **Insert a fix only when the fix time is new** for that tracker. A poll that
   sees the same fix again writes nothing to `trackers.fixes`. The insert is
   idempotent on `(tracker_id, fix_at)`, so a replay is harmless.
4. Evaluate the rules (below) for every watched tracker.
5. Beat the heartbeat `trackers:poll` (threshold: six poll intervals, at least
   30 minutes).

A failed poll writes no fixes, evaluates **no rules**, and does not beat. The
heartbeat's staleness check is what reports a broken poller. This separation is
the point of the module: "the tracker went quiet" and "we stopped being able to
ask" are different facts and must never be confused, so rules run only on
answers the vendor actually gave.

A tracker the vendor stops listing is kept, marked `missing_since`, and treated
by the rules as returning no state.

## Rules and alerts

Rules are evaluated per tracker after each successful poll. Each rule is a
condition that is **open** or **closed** for a tracker, kept in
`trackers.conditions`. A notification is sent on the transition, not on every
poll.

| Rule | Opens when | Closes when | Default priority |
| --- | --- | --- | --- |
| `stale` | the newest fix is older than `staleHours` | a newer fix arrives | `notice` |
| `left-zone` | the newest fix is outside the tracker's zone by more than the fix's accuracy | a fix lands inside the zone | `interrupt` |

- **`stale`** defaults to 24 hours and is set per tracker, because a tracker on
  something parked for a week is not one on a daily bag. A tracker with no fix
  at all opens `stale` from the time the module first saw it.
- **`left-zone`** needs a zone: a center and a radius. The test is
  `distance > radius + accuracy`, so an imprecise fix near the edge does not
  open it. A fix with no accuracy uses `defaultAccuracyMeters` (default 150).
- An open condition is **re-announced** after `remindHours` (default 24, 0 to
  disable) while it stays open, at `notice` priority whatever its first priority
  was. Interrupts are earned once.
- A close sends one `notice` when the open had been announced.
- Notifications go through `fastify.notify`. Without it the module still polls
  and stores, and says at boot that alerts are off.
- The body states the tracker's name, the rule, the last fix time and age, the
  accuracy, and a map link to the fix. Nothing else.

Rules apply only to trackers the instance file marks as watched. An unlisted
tracker is polled and stored, and raises nothing.

## Storage

Schema `trackers`.

| Table | Holds |
| --- | --- |
| `trackers.trackers` | one row per `(provider, provider_tracker_id)`: name, kind, `first_seen_at`, `last_polled_at`, `missing_since`, the newest fix denormalized for cheap reads |
| `trackers.fixes` | one row per distinct fix: `tracker_id`, `fix_at`, `latitude`, `longitude`, `accuracy_meters`, `reported_by`, `observed_at` (when we first saw it), `details JSONB` (the provider's allowlisted extras); unique on `(tracker_id, fix_at)` |
| `trackers.conditions` | one row per `(tracker_id, rule)` opening: `opened_at`, `announced_at`, `last_reminded_at`, `closed_at`, and the fix that opened it |
| `trackers.provider_state` | one row per provider: the stable client id |

Fixes are never updated or pruned by the module. At one row per movement this is
small for years.

## Configuration

Every value arrives through the host's env schema as `trackersConfig`. The
package reads no environment itself.

| Setting | Meaning | Default |
| --- | --- | --- |
| `TRACKERS_TILE_EMAIL`, `TRACKERS_TILE_PASSWORD` | the vendor account. Both or the provider is off | unset |
| `TRACKERS_POLL_MINUTES` | poll interval | 5 |
| `TRACKERS_RULES_FILE` | path to the instance's rules file | unset |
| `TRACKERS_DISABLE_SYNC` | keep the routes, stop the poll | false |

With no provider configured the module registers its routes, logs that it is
off, and schedules nothing. With no rules file it polls and stores and raises
nothing.

The rules file is instance data and lives outside this repository. An
`EXAMPLE_`-prefixed sample ships with the package:

```json
{
  "zones": { "home": { "latitude": 0, "longitude": 0, "radiusMeters": 150 } },
  "trackers": [
    { "match": { "name": "EXAMPLE bike" }, "staleHours": 24, "zone": "home" },
    { "match": { "name": "EXAMPLE keys" }, "staleHours": 72 }
  ],
  "defaults": { "remindHours": 24, "defaultAccuracyMeters": 150 }
}
```

`match` is by the vendor's tracker name or id. The file is read at boot and on
each poll when its modification time changes, so a threshold change needs no
restart. A file that fails to parse keeps the last good rules and sends one
`notice`.

## HTTP surface

Read-only, for the agent and the admin UI.

- `GET /trackers`: every tracker with its newest fix, its age, and its open
  conditions.
- `GET /trackers/:id/fixes?since=&until=&limit=`: the log, newest first, each fix with its `reported_by` and `details`.
- `GET /trackers/conditions?open=true`: open and recent conditions.

## Out of scope

- The vendor's history endpoint, ringing a tracker, marking one lost.
- A map UI. A fix carries a map link and that is enough.
- Guessing a cause. The module reports quiet and movement, not theft.
- A local Bluetooth presence listener. It is the better signal for "is it still
  at home" and is the reason the provider seam exists. It gets its own spec.

## Principles

- **Alert on the absence of success.** The module exists because a vendor did
  not. Its own poller is held to the same rule through the heartbeat.
- **Interrupts are earned.** One interrupt per departure, reminders at `notice`.
- **Degrade, don't fail.** Missing credentials, a missing rules file or a
  missing notifier each turn off one capability and say so at boot.
- **The toolkit is generic; the instance is private.** Accounts, trackers and
  places live in env values and one instance file.
