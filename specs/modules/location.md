# Module: Location

Where the owner's own devices are, reported by the devices themselves: a
position on a schedule, and a fresh one when the service asks. The positions
are kept, so the module is also the record of where a device has been.

Other modules read it. Trackers is the first: before it raises an alarm that a
tagged thing is somewhere the owner did not leave it, it asks whether the
owner's phone is there too (see `specs/modules/trackers.md`, "With the owner").

The app that runs on the phone is outside this toolkit. The contract below is
all the module knows of it.

## What a position is, and what it is not

**A position is where one device was at a stated time**, with that device's
accuracy. It is not where the owner is: a phone left on a desk reports the
desk. Nothing the module says goes further than "this device, at this time,
within this many meters".

No new position has several causes: the device is off, offline, in a battery
saver, or the app lost its permission. The module can say a device went quiet.
It cannot say why.

## Devices

A device is a phone or tablet that reports its own position.

- The app picks a stable `device_id` (a UUID it generates once) and registers
  with `PUT /location/devices/:device_id`, body
  `{ name, platform, push?: { kind, token } }`. The call is an upsert: the app
  repeats it whenever its push token changes. `device_id` must be a UUID.
  `201` when the device is new, `200` when it was known. A call without `push`
  clears it.
- `push` says how the module can ask this device for a position (see "Asking
  for a position"). A device without it still reports on its own schedule and
  is never asked.
- `DELETE /location/devices/:device_id` retires the device: it stops being
  asked and stops counting as one of the owner's devices. Its positions stay.
  Registering it again brings it back.
- Nothing about a device is configured on the instance. A device exists because
  it registered.

Every registered device is the owner's. The module has no notion of another
person's device, and a deployment that wants one needs a spec change first.

## Reporting a position

`POST /location/positions`, body:

```json
{
  "device_id": "…",
  "at": "2026-01-01T12:00:00-05:00",
  "latitude": 0.0,
  "longitude": 0.0,
  "accuracy_meters": 12,
  "trigger": "request",
  "request_id": "…"
}
```

- `at` is when the device took the position, with a UTC offset. A time with no
  offset is rejected, and so is one more than five minutes ahead of the server.
- `trigger` says why the device took it: `request` (answering a location
  request, with its `request_id`), `periodic` (the app's own background
  schedule) or `foreground` (the app was opened). An unknown value is rejected,
  so a new reason is a spec change.
- `accuracy_meters` may be null when the device gave none. Optional
  `altitude_meters`, `speed_mps` and `heading_degrees` are stored when sent.
- An unregistered or retired `device_id` is `404`. The insert is idempotent on
  `(device_id, at)`: `201` when new, `200` on a replay.
- A position that carries a `request_id` marks that request answered. A
  `request` position must carry one. An id that names no request of that
  device is stored and marks nothing.
- The body may instead be `{ "positions": [ … ] }`, up to 500 of the same
  objects, for a device that was offline and is catching up. Each is judged on
  its own, and the response is `200` with
  `{ stored, replayed, rejected: [ { index, status, error } ] }`, where
  `status` is the `400` or `404` that position would have had alone.

**Positions are never pruned by the module.** They are the trail. At one row
every few minutes per device this is small for years.

## Asking for a position

`fastify.location.request(reason)` asks every registered device that has `push`
for a position now, and returns one request per device. A request is a row in
`location.requests`: the device, when it was sent, the caller's `reason` (a
short string such as `agent` or `trackers:stranger-ping`), when it was
answered and by which position, or the error that stopped it.

- A request is **answered** when a position carrying its `request_id` is
  stored. The module then emits `position` to in-process listeners, so a caller
  that is waiting acts at once and does not poll.
- A request is **pending** from when it was sent until it is answered or
  `requestSeconds` (default 60) have passed. After that it has **timed out**. A
  position that answers a timed-out request is still stored and still marks the
  request answered; it is only late.
- At most one request per device is pending at a time. A second caller inside
  that window joins the pending request and gets its id.

A request goes out through a requester, one per push `kind`:

```ts
interface LocationRequester {
  readonly kind: string                      // e.g. "fcm"
  request(token: string, requestId: string, ttlSeconds: number): Promise<void>
}
```

A requester throws `unregistered` when the push service says the token is dead.
The module then clears that device's `push`, and the device goes on reporting
on its own schedule until it registers again. Any other failure is recorded on
the request row, and that request is not pending.

### The first requester: Firebase Cloud Messaging

Kind `fcm`. It sends a data-only, high-priority message
`{ "type": "location-request", "request_id": "…" }` with a time to live of
`requestSeconds`, so a phone that comes back online later is not woken for a
question nobody is still asking. It authenticates with a service account key
file, and gives up on a send that has not finished in 10 seconds. Without the
file, or with a key that cannot sign, there is no requester: devices still register and
report, nothing is asked, and the module says so at boot.

## What other modules get

The module decorates the host with `fastify.location`:

- `devices()`: the registered devices.
- `nearest(deviceId, at, withinSeconds)`: that device's position nearest in
  time to `at`, before or after, or null when none is within the window.
- `latest(deviceId)`: its newest position.
- `position(id)`: one stored position.
- `request(reason)`: as above.
- `requests(ids)`: those requests, each with its `status`: `pending`,
  `answered`, `timed_out` or `failed`. The status is worked out when read,
  from `sent_at` and `requestSeconds`.
- `on('position', listener)`: every stored position, as it is stored.

A module that reads location works without it: when `fastify.location` is
absent it behaves as if no device had registered.

## Storage

Schema `location`.

| Table | Holds |
| --- | --- |
| `location.devices` | one row per `device_id`: name, platform, `push_kind`, `push_token`, `registered_at`, `retired_at`, the newest position denormalized for cheap reads |
| `location.positions` | one row per position: `device_id`, `at`, `latitude`, `longitude`, `accuracy_meters`, the optional altitude, speed and heading, `trigger`, `request_id`, `received_at`; unique on `(device_id, at)` |
| `location.requests` | one row per request: `device_id`, `reason`, `sent_at`, `answered_at`, the answering position, `error` |

A push token is a credential for waking one app on one phone. It is stored
because the module must use it, returned by no route, and never logged.

## Configuration

Every value arrives through the host's env schema as `locationConfig`. The
package reads no environment itself.

| Setting | Meaning | Default |
| --- | --- | --- |
| `LOCATION_FCM_SERVICE_ACCOUNT_FILE` | path to the service account key the `fcm` requester signs with. Unset means no requester | unset |
| `LOCATION_REQUEST_SECONDS` | how long a request stays pending, and the push message's time to live; 1 to 600 | 60 |

## HTTP surface

For the app:

- `PUT /location/devices/:device_id`, `DELETE /location/devices/:device_id`
- `POST /location/positions`

For the agent and the admin UI:

- `GET /location/devices`: each device with its newest position, that
  position's age, and whether it can be asked.
- `GET /location/positions?device_id=&since=&until=&limit=`: the trail, newest
  first.
- `POST /location/requests?wait=<seconds>`: ask now, with reason `agent`.
  Returns the requests, and with `wait` (at most 30, and never past `requestSeconds`) holds the response until
  every request is answered or the wait ends, then returns the positions that
  arrived. This is how the agent answers "where is the phone right now".
- `GET /location/requests?since=&limit=`: recent requests and how each ended.

These routes carry the trust of the host's other routes. The module adds no
authentication of its own.

## Out of scope

Each of these is planned as its own spec change on this module, and nothing
above is meant to stand in its way.

- **Trails.** Denser sampling while the device moves, and a day read as a path
  with its stops, for the agent and the admin map.
- **Places and geofences.** Named places in an instance file, and an event when
  a device enters or leaves one.
- Devices that belong to anyone but the owner.

## Principles

- **A position is a fact about a device.** Time, place and accuracy, said
  plainly. Whether the owner was there is for the reader to judge.
- **Ask, then wait briefly.** A fresh answer is worth a few seconds. It is never
  worth holding a caller past `requestSeconds`.
- **Degrade, don't fail.** No key file means nothing is asked. No registered
  device means every reader carries on as before.
- **The toolkit is generic; the instance is private.** Devices register
  themselves, keys live in a file the instance names, and no place or person is
  committed here.
