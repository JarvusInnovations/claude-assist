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

The log never depends on a vendor's history endpoint: its window is short and
its shape is undocumented. Where an account has one, the module uses it only to
fill in fixes the poll did not see. See "Filling gaps from vendor history".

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
  isReporter: boolean   // one of the owner's phones, not a tag; see "Whose phone reported it"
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

## Whose phone reported it

A crowd-found tracker gets two kinds of fix. One comes from the owner's own
phone, which means the thing was within Bluetooth range of the owner. The other
comes from a stranger's phone passing by. They mean different things, so the
module tells them apart.

- A provider marks a tracker as a **reporting device** (`isReporter: true`) when
  it is one of the owner's phones and not a tag. For Tile that is a tracker of
  kind `PHONE`.
- A reporting device's own fixes carry its own reporter id. So the **own
  reporters** are the distinct `reportedBy` values on fixes of reporting
  devices. They are kept in `trackers.own_reporters` and learned as fixes
  arrive. Nothing is configured.
- A fix is **own** when its `reportedBy` is an own reporter, **other** when it
  has a different one, and **unknown** when it has none. This is computed when
  read, so a fix stored before its reporter was learned is classed correctly
  later.
- An own fix is **weak trailing** when the owner's phone was walking away from
  the tracker as it heard it. A fix's position is the phone's, and a weak signal
  means the phone was far from the tracker, up to about 100 meters, while the
  fix still carries the phone's small accuracy radius. So when the owner leaves
  a tracker where it is, the phone's last faint report puts the tracker where
  the owner went.

  A fix has a **signal reading** when its `advertised_rssi` (in `details`, a
  negative whole number of dBm) is a number below 0. The vendor sends 0 when it
  has no reading, so 0, a positive value, a non-number or no value at all is
  no reading. A fix is **moving** when its `speed` (in `details`, meters per
  second) is a number at or above `movingSpeed` (default 1). A negative speed
  is the phone saying it does not know, and is not moving.

  An own fix is weak trailing in either of two cases.
  1. **A faint report after stronger ones.** All of these hold:
     - it has a signal reading, at or below `weakRssi` (default -88);
     - among the up to three own fixes just before it in time that have a
       signal reading and are no more than `weakWindowMinutes` (default 30)
       older, at least one is stronger than it by `weakDropDb` (default 10) or
       more.
  2. **A report from a phone on the move with no usable signal.** It is moving,
     and it has no signal reading or one at or below `weakRssi`. A phone that
     is walking or driving past and hears the tracker faintly, or reports it
     with no reading at all, says where the phone was going, not where the
     tracker is. A tracker carried by the owner is heard strongly, so a strong
     moving own fix is kept.

  Otherwise an own fix is not weak trailing: an own fix with no signal reading
  that is not moving (a history fix never has either) is kept, and so is a weak
  own fix that is not moving with no stronger earlier own fix, or one that
  follows fixes as weak as itself: then it may be all there is to go on.
  `ignoreWeakOwnFixes` (default true) turns the whole behavior off; it, the
  three thresholds and `movingSpeed` are set in the rules file's `defaults` or
  per tracker. A weak trailing own fix is still an own fix everywhere else: it
  closes `stranger-ping` and counts for `stale` like any other.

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

## Filling gaps from vendor history

The poll sees one fix per tracker per pass. A tracker pinged three times inside
one interval loses two of them, and nothing before the module was installed is
there at all. Some vendors keep a short history of every fix. When the account
has it, a second task brings those fixes into the log.

- It is an optional provider method,
  `listHistory(providerTrackerId, from, to): Promise<ProviderFix[]>`. A provider
  without it is skipped. A provider whose account lacks the feature raises
  `unavailable` and the task logs it once per run.
- One scheduler task, `trackers:history`, every `historyHours` (default 6, 0
  turns it off), for **watched trackers only**, `missing` ones included.
- Each tracker keeps `history_synced_through`. A run asks from an hour before
  that time up to now. A tracker with none asks for the last 30 days, which is
  the backfill: the first run after the feature is turned on.
- The provider asks in windows of 3 days and halves a window that comes back at
  the vendor's cap, so no fix is lost to truncation. It sorts and removes
  duplicate times.
- A history fix is inserted only when its time is new for that tracker. A fix
  the poll already stored is kept as it is, with its reporter. The other way
  round, when the poll later reports a fix that history stored first, the
  poll's report replaces it in place (same fix, now `source: poll`), because it
  carries the reporter a `stranger-ping` needs.
- A stored fix says where it came from: `source` is `poll` or `history`.
- **A history fix has no reporter.** It is `unknown` by class, with empty
  `details`. So it never opens, closes or re-announces a `stranger-ping`, it is
  skipped when counting the fixes that close one, and it is never an anchor.
- **History raises nothing.** The history task evaluates no rules and sends no
  notification. A history fix older than the tracker's newest fix does not
  change the denormalized newest fix. One that is newer does, and the next poll
  evaluates rules as usual.
- A failed run writes what it had fetched for the trackers that finished, moves
  only their cursors, and does not touch the poll or its heartbeat. The history
  task has its own heartbeat, `trackers:history`, beaten only by a run in which
  every tracker asked answered (threshold: four history intervals). An account
  without the feature therefore lets it go stale, which says to turn it off.
- With no rules file nothing is watched, so the task is not scheduled.
- The estimate and the map use history fixes like any other. An own-phone visit
  that only history saw is not known to be own, so it does not end an episode.

For Tile the call is the location history for one tracker over a time range. It
needs the vendor's paid plan, keeps about 30 days, and returns at most 10,000
fixes for one request, dropping the oldest. Each entry has a time, a position
and an accuracy, and nothing else.

## Rules and alerts

Rules are evaluated per tracker after each successful poll. Each rule is a
condition that is **open** or **closed** for a tracker, kept in
`trackers.conditions`. A notification is sent on the transition, not on every
poll.

| Rule | Opens when | Closes when | Default priority |
| --- | --- | --- | --- |
| `stale` | the newest fix is older than `staleHours` | a newer fix arrives | `notice` |
| `left-zone` | the newest fix is outside the tracker's zone by more than the fix's accuracy | a fix lands inside the zone | `interrupt` |
| `stranger-ping` | the newest fix is an **other** fix farther from the tracker's anchor (the median of its recent own fixes) than that fix's **bound** (set by its signal strength, accuracy and report lag, at most `ceilingMeters`) plus the anchor's **radius** (how well the anchor is known), it is not that close to the tracker's **newest own fix** either, and the tracker is not **with the owner** (opening may be held a few minutes while an owner's phone may still report, or a few seconds while one is asked) | an **own** fix arrives, or the newest `closeFixes` polled fixes are all back within their bounds plus the radius of the anchor, or the newest fix is an other fix that passes the with-owner test | `interrupt` |

- **`stale`** defaults to 24 hours and is set per tracker, because a tracker on
  something parked for a week is not one on a daily bag. A tracker with no fix
  at all opens `stale` from the time the module first saw it.
- **`left-zone`** needs a zone: a center and a radius. The test is
  `distance > radius + accuracy`, so an imprecise fix near the edge does not
  open it. A fix with no accuracy uses `defaultAccuracyMeters` (default 150).
- **`stranger-ping`** is the "it is somewhere I did not leave it" alarm. The
  **anchor** is where the owner's own phones last put the tracker: the
  component-wise median of the newest `anchorFixes` own fixes (default 5, a
  whole number of at least 1), that is the median of their latitudes and the
  median of their longitudes, where an even count takes the mean of the two
  middle values. A tracker with fewer own fixes uses the ones it has; one own
  fix is the anchor by itself, so `anchorFixes: 1` makes the anchor the newest
  own fix. The median is there because an owner's phone sometimes reports the
  tracker from a stale location of its own: one stray own fix must not move the
  anchor, or the next ordinary stranger's ping beside the tracker's real spot
  raises a false alarm. For the same reason a **weak trailing** own fix (see
  "Whose phone reported it") is left out: the anchor is taken over the newest
  `anchorFixes` own fixes that are not weak trailing, each judged against the
  own fixes before it. The median alone does not cover this when the weak fix is
  the newest and `anchorFixes` is small. If leaving them out would leave no own
  fix at all, the anchor uses the newest `anchorFixes` own fixes as they are. A
  tracker with no own fix on record uses its oldest fix stored by the poll.
  It is on for every watched tracker unless its entry says
  `"strangerPing": false`, and `ceilingMeters` and `anchorFixes` are set per
  tracker or in `defaults`. While it is open, an other fix farther than
  `ceilingMeters` from the fix last announced is announced again at
  `notice`, because the thing is moving: the open already earned the
  interrupt, and a moving thing reports again every poll. The body adds the distance from the
  anchor (from the fix's tested point), the bound the fix was tested against,
  how far the fix was moved for the phone's motion when it was, the anchor's
  radius (`anchor ±N m`), and the anchor's age, which is the age of the newest own fix
  it was built from.
- **The anchor's radius.** The anchor is a point and a radius: how far the
  tracker may really be from the point, given the evidence behind it. One own
  fix is fragile, and own fixes that disagree say the point is loose, so:

  ```
  radius = max(15 m, 30 m / sqrt(n), median distance of those n own fixes from the anchor)
  ```

  where `n` is the number of own fixes the median was taken over. 30 m is what
  one own fix is worth: the owner's phone was within Bluetooth range of the
  tracker when it reported, and its position carries GPS scatter. More fixes
  shrink it, down to the 15 m floor; scattered ones hold it open. The fixes'
  own `accuracy_meters` is not used: an owner's phone at rest repeats one
  cached position with a coarse accuracy (150 m is common) while its reports
  land within a few meters of each other, so the accuracy says nothing about
  the anchor. An anchor that is the oldest polled fix (no own fix on record)
  has that fix's bound as its radius. The two constants are fixed in code, from
  a replay of a parked tracker's reports against its known position: the true
  spot fell inside the circle at every stage.

  The tests become circle against circle: an other fix opens when
  `distance > bound + radius`, that is, when the fix's circle and the anchor's
  do not touch, and a fix in a close run is back when
  `distance <= bound + radius`, where `distance` is from the fix's tested
  point (moved for the phone's motion, see "The bound"). `ceilingMeters` caps
  only the signal part of the bound: the radius measures the anchor and the
  motion part the phone's travel, not how far it can hear.
- **The bound.** An other fix's position is the reporting phone's, and a phone
  hears a tracker from farther off the weaker the signal is: a long-range tag
  in a parked car is heard by phones passing up to about 140 meters away. So
  whether an other fix still fits the tracker being at its anchor is tested
  against a bound worked out for that fix, in two parts: how far the phone can
  have been from the tracker when it heard it (the **signal** part), and how
  far the phone moved between hearing it and taking the position the fix
  carries (the **motion** part).

  ```
  range(rssi) = 20 m                              rssi at or above -60
              = 20 m + 4.125 m × (-60 - rssi)     rssi between -60 and -100
              = 185 m                             rssi at or below -100
  signal      = min(ceilingMeters, max(30 m, range(rssi) + accuracy))
  bound       = signal + motion
  ```

  `rssi` is the fix's signal reading (see "Whose phone reported it") and
  `accuracy` its `accuracy_meters`. A fix with no signal reading, or with no
  accuracy, has `ceilingMeters` as its signal part: nothing says the phone was
  close. The 30 m floor keeps a strong, precise fix from opening on the scatter
  of GPS alone. `ceilingMeters` (default 75, a number above 0) is the farthest
  a phone can hear this tracker, so it caps the signal part only: a tracker
  whose owner wants a tighter or looser alarm sets it, and a long-range tag in
  a parked car heard from the street wants a larger one. When `ceilingMeters`
  is below 30 it is the signal part for every fix. The curve's numbers are
  fixed in code, from a replay of real street reports; only the ceiling is a
  setting.

  **The motion part.** The phone hears the tracker at `discovery_timestamp`
  (in `details`, epoch milliseconds) and takes its position at the fix time;
  the two are up to about 25 seconds apart, either way round. A phone moving
  in a car covers a hundred meters in that time. `lag = discovery_timestamp -
  fix time`, in seconds, positive when the phone heard the tracker after it
  took its position.
  - **The fix carries a speed and a course** (`speed` and `course` in
    `details`, each 0 or more; a negative value means the phone did not know):
    the module moves the fix's position to where the phone was when it heard
    the tracker, `speed × lag` meters along `course` (degrees clockwise from
    north; a negative lag moves it back). That moved point is what is tested
    against the anchor, and the motion part is only what is left uncertain
    about the move:

    ```
    displacement = speed × |lag|
    motion       = hypot(speedAccuracy × |lag|, displacement × courseAccuracy in radians)
    ```

    `speedAccuracy` and `courseAccuracy` are `speed_accuracy` and
    `course_accuracy` in `details` when 0 or more; when the phone did not give
    one, that term is a quarter of the displacement.
  - **Otherwise**, where the phone was is unknown, so the fix stays where it is
    reported and the motion part is the whole of how far the phone could have
    gone: `|lag| × speed`, with 3 meters per second when the phone gave no
    speed. No `discovery_timestamp` means a motion part of 0.

  The motion part is added after the ceiling, never cut by it: a report taken
  from a moving phone is not heard from any farther away. In a replay against
  a parked car's known position, moving the 17 reports that had a speed and a
  course brought their median distance from the car from 72 m to 54 m and the
  worst from 181 m to 110 m. Of the 7 that moved 50 m or more, 6 came
  closer, and moving the other way made them worse. A report 181 m off, taken
  15 seconds before the phone heard the car at 7 m/s, came out 91 m off; under
  the old rule, with the motion inside the ceiling, it raised a false alarm at
  a 150 m ceiling.
- **The newest own fix.** The median is right for a tracker at rest and lags
  one that has just moved: when the owner carries a tracker somewhere new, the
  anchor stays at the old place until most of the newest `anchorFixes` own
  fixes are at the new one. In that gap a stranger's phone reporting the
  tracker beside the owner, right where the owner's own phone just put it,
  would open `stranger-ping`. So an other fix F that would open it is first
  tested against the tracker's newest own fix O, and does not open when
  `distance <= bound + radius`, with `distance` from F's tested point to O,
  `bound` F's own bound and `radius` the anchor's radius, the same circle
  against circle as the anchor test with O in place of the median. O counts
  only when all of these hold:
  - it is the newest own fix that is not **weak trailing**. A weak trailing own
    fix says where the owner's phone went, not where the tracker is, so it
    never counts here: the test passes over it to the newest own fix that is
    not weak trailing, and with none, no own fix counts. With
    `ignoreWeakOwnFixes: false` the newest own fix counts as it is.
  - `F.fix_at - O.fix_at` is at most `newestOwnMinutes` (default 30, a number
    above 0, set per tracker or in `defaults`). The default is
    `weakWindowMinutes`: the span over which the module already takes one own
    fix to speak for the ones after it. Past it the median alone decides. It is
    longer than `withOwnerMinutes` on purpose: an own fix is the owner's phone
    hearing the tracker itself, not a stand-in for where the owner is, and
    after a move the owner's phone can go longer than `withOwnerMinutes`
    without reporting the tracker again.
  - O's `accuracy_meters` is not read, for the reason the anchor's radius does
    not read it: an owner's phone at rest reports a coarse cached accuracy
    while its reports land within meters of each other.

  The test runs before the with-owner test, so a fix it keeps quiet asks no
  phone. This only keeps a fix from opening. It never closes an open condition, never
  holds back a re-announcement, and changes no other test: a fix away from
  both the anchor and the newest own fix opens exactly as before, so a
  tracker taken from where the owner left it still alarms on the first
  stranger's report away from that spot.
- **What the module keeps about each decision.** An opened `stranger-ping`
  keeps, in the condition's `decision`, the inputs it opened on: the fix,
  the anchor (kind, how many own fixes, the newest one's time, the distance,
  the fix's bound, how far it was moved, the radius), the newest-own-fix test
  (the own fix, its age against F, the distance and what it was tested
  against, or why no own fix counted: none, weak trailing, too old), the
  with-owner verdict and how asking went (`off`, not asked and why, answered,
  or no answer). A fix beyond the anchor that does not open logs the same
  inputs once per evaluation at `info`, with the reason: the newest own fix,
  with the owner, or held. Ids, times and meters only: no position.
- **`jitterMeters`** is the old name of `ceilingMeters`, from when the test was
  one flat distance. It is still read, so an existing rules file keeps working:
  per tracker, `ceilingMeters` wins over `jitterMeters` in the same entry, and
  either one in an entry wins over `defaults`; in `defaults`, `ceilingMeters`
  wins over `jitterMeters`. New files use `ceilingMeters`.
- An open **`stranger-ping`** also closes when later fixes put the tracker back
  where it was left. One outlying other fix can open it, and without this it
  would stay open until an own phone next heard the tracker, however many other
  phones reported it back at its anchor in between. It closes when the newest
  `closeFixes` fixes stored by the poll (default 2, a whole number of at least
  1, set per tracker or in `defaults`) are each within their own bound plus the
  radius of the current anchor, each has a reporter, and the newest of them is an other fix.
  An own fix in that run counts as within. History fixes are skipped:
  they neither count toward the run nor break it. Requiring more than one fix
  keeps a single report near the anchor from closing an alarm the next report
  would reopen. The test runs on every evaluation of a tracker with an open
  `stranger-ping`, not only when a fix arrives, so a condition already open is
  closed by the next poll once its newest fixes qualify. The close is an
  ordinary close: one `notice` if the open had been announced, saying that
  another phone reported it back near its anchor, and stating the largest bound
  plus radius among the other fixes in the run as the distance it is back
  within. After it closes, a later other fix beyond its bound plus the radius
  opens a new one as usual.
- **With the owner.** When the owner carries a tracker somewhere new and the
  owner's phone has not reported it for a while, a stranger's phone can report
  it at the new place, beside the owner. So before `stranger-ping` opens on an
  other fix F, and before an open one is re-announced as moved, the module asks
  whether the tracker is **with the owner**. The owner's phones are the
  reporting devices of the same provider (trackers with `is_reporter`, never
  the tracker itself); a phone-kind tracker without `is_reporter` (someone
  else's phone shared into the account) is not one. A phone's positions are
  its stored fixes, `poll` or `history`: the poll stores them for every listed
  tracker, watched or not, so the phones need no rules entry. A position's
  time is its `fix_at`, the time the vendor gives for the phone's own location,
  as for any fix, never the time the poll saw it.
  - **The test.** A phone's position lags the phone, which may be moving with
    the owner, so the test allows for travel. For each phone take its stored
    position P nearest in time to F (before or after), with
    `dt = |F.fix_at - P.fix_at|` in seconds. The tracker is with the owner when,
    for some phone, `dt <= withOwnerMinutes * 60` and
    `distance(P, F) <= allowance(dt)`, where

    ```
    rate         = max(withOwnerSpeed, withOwnerSpeedFactor * min(phoneSpeed, withOwnerSpeedCap))
    allowance(dt) = withOwnerMeters
                  + rate * min(dt, withOwnerSpeedSeconds)
                  + withOwnerSpeed * max(0, dt - withOwnerSpeedSeconds)
    ```

    Defaults: `withOwnerMeters` 75 (the default `ceilingMeters`),
    `withOwnerMinutes` 15, `withOwnerSpeed` 5 meters per second,
    `withOwnerSpeedFactor` 1.5, `withOwnerSpeedCap` 45 meters per second,
    `withOwnerSpeedSeconds` 120. Plain distance, no allowance for accuracy.
  - **The phone's speed.** A phone in a moving car covers 30 meters a second,
    so a stranger's report a few tens of seconds off from the phone's position
    lands hundreds of meters from it, far outside 5 meters a second of travel.
    On a car trip, trackers riding with the owner raised 16 false pushes this
    way. So the travel rate scales with how fast the phone itself was going
    around P, `phoneSpeed` in meters per second:
    - P's own reported speed when it carries one: `speed` in a vendor phone
      fix's `details` when 0 or more, or a location position's `speed_mps`.
    - Otherwise, for a vendor phone fix, the distance between P and that
      phone's stored fix nearest in time to P (before or after, not P itself)
      over the time between them, when that is more than 0 and at most 10
      minutes.
    - Otherwise 0, and the test is exactly the flat `withOwnerMeters +
      withOwnerSpeed * dt`. A location position carries no neighbor (the
      location module hands out one position per device near a time), so
      one with no `speed_mps` has a speed of 0.

    The scaled rate covers only the first `withOwnerSpeedSeconds` of `dt`: a
    speed is true around the moment it was taken, not for the next quarter of
    an hour. Any `dt` beyond that accrues at `withOwnerSpeed`. A phone at rest
    has a speed of 0, so for it the test is as before: a far report still
    fails. The cap keeps a GPS glitch from opening the window wide. The cost:
    a tracker left behind as the owner drives off is taken for with the owner
    if a stranger reports it in the first minute or two, while the allowance
    still covers the gap; the next report alarms as usual.
  - **The hold.** When the test fails but a phone was live just before F, a
    fresher position from it may be about to arrive. A phone is **pending** for
    F when it has a position no more than `withOwnerMinutes` before F and none
    at or after F. While some phone is pending, the module waits: it neither
    opens nor re-announces on F. The wait ends when a pending phone's position
    at or after F is stored (the test runs again with it, and decides), or when
    `withOwnerHoldMinutes` (default 5, 0 turns the hold off) have passed since F
    was first evaluated, taken as F's `observed_at`, when the poll stored it.
    Then it opens. The hold is worked out from stored fixes on each evaluation,
    so it survives restarts and needs no state of its own. With no phone
    position in the `withOwnerMinutes` before F there is no hold. The cost: an
    alarm can be late by up to `withOwnerHoldMinutes` when an owner's phone was
    recently live.
  - When the tracker is with the owner, no `stranger-ping` opens and an open
    one is not re-announced. Being with the owner also closes an open one: when
    the newest fix is an other fix and passes the test, the condition closes
    through the ordinary close, with one `notice` if it had been announced,
    saying the tracker was reported next to one of the owner's phones. This
    clears an alarm opened before the test existed on the next evaluation. The
    hold never closes anything.
  - Nothing else changes: the anchor, the other two closes, `missing`, `stale`
    and `left-zone` are as above. `withOwner: false` turns all of this off.
    `withOwner`, `withOwnerMeters`, `withOwnerMinutes`, `withOwnerSpeed`,
    `withOwnerSpeedCap` (each a number above 0), `withOwnerHoldMinutes`,
    `withOwnerSpeedFactor` and `withOwnerSpeedSeconds` (each 0 or more) are
    set per tracker or in `defaults`. `withOwnerSpeedFactor: 0` or
    `withOwnerSpeedSeconds: 0` turns the phone's speed off and leaves the
    flat test.
  - **The owner's own devices.** When the location module is present
    (`specs/modules/location.md`), every device registered there is one of the
    owner's phones in this test, for every provider's trackers, next to that
    provider's reporting devices. Its positions are its location positions, and
    a position's time is its `at`. The test does not change.
  - **Asking first.** A registered device can be asked for a fresh position, so
    when the test fails for an other fix F that would open `stranger-ping` or
    re-announce an open one, the module asks before it alarms.
    1. It calls `fastify.location.request('trackers:stranger-ping')` once per
       fix, and keeps the request ids with F's id in
       `trackers.location_asks`. A later evaluation of the same F asks nothing.
       It does not ask when every device that can be asked already has a
       position at or after F's `fix_at`, or when no device can be asked.
       It does not ask about a fix older than `withOwnerMinutes` either: no
       answer could fall inside the test's window, so it decides as if nothing
       were asked. And it never waits on the asking itself for more than 15
       seconds; past that it logs a warning and decides as if nothing were
       asked.
    2. While a request for F is pending, the module holds as above: it neither
       opens nor re-announces on F.
    3. When a position answering one of F's requests is stored, the module
       evaluates that tracker at once and does not wait for the next poll.
       Every tracker that request was made for is evaluated together, in one
       evaluation, so the pushes they raise can be grouped (see "One push per
       event" below).
    4. When every request for F is answered or has timed out, the outcome
       stands. An answering position is tested itself, with the same formula
       and `dt` from F's `fix_at` to its `at`, next to the nearest-in-time
       position, so a nearer periodic position cannot hide it. Some device's
       position passes the test: the tracker is with the owner, and an open
       condition closes as above. At least one request was answered and none passes: the condition
       opens or re-announces now, and the module no longer holds for the
       vendor's reporting devices on this fix, because an answered request is
       fresher than anything the vendor will send. No request was answered:
       the hold is what it was without asking, on the vendor's reporting
       devices and `withOwnerHoldMinutes`. When it then opens, the opening
       message says the owner's phone was asked for its position and did not
       answer, so an alarm raised without that check reads as one.
    5. The module sets a one-shot timer for the end of the request's pending
       time and evaluates the tracker then. Trackers whose timers end at the
       same moment share one timer and one evaluation. A restart loses the
       timer and nothing else: the asks are rows, and the next poll evaluates
       with them.

    The cost: with a device registered and reachable, an alarm on a tracker
    that really left without the owner is late by the time the phone takes to
    answer, a few seconds as a rule, and by the location module's
    `requestSeconds` at most when the phone does not answer.
    `withOwnerAsk: false`, per tracker or in `defaults`, turns asking off and
    leaves the registered devices in the test.
- **One push per event.** Several trackers carried together are heard by the
  same stranger's phone at the same moment, and each would raise its own
  `stranger-ping`. On that car trip, three trackers in one car alarmed
  separately off one report. So within one evaluation, the `stranger-ping`
  pushes for an open (or the retry of an open not yet announced) and for a
  move are gathered and grouped by the fix each is about. Two fixes are one
  event when they have the same reporter and the same fix time, or when their
  fix times are within 60 seconds of each other and their positions within
  `withOwnerMeters` of each other (the smaller of the two trackers' values).
  Grouping is transitive: a fix that is one event with either of two others
  joins both. A group of one sends the push it would have sent alone. A larger
  group sends one push that names every tracker in it, at the highest
  priority any of them would have had (an open's `interrupt` outranks a
  move's `notice`), with one paragraph per tracker in the body (what its own
  push would have said) and the map link of the first tracker at that
  priority. The title is `A, B and C: another phone reported them away from
  their anchors`, or `A and B: reported again, moved, away from their
  anchors` when every one is a move. Conditions still open, announce and
  close per tracker: only the push is shared, and when it is sent every
  tracker in it is marked announced; when it fails, none is, and each is
  retried on the next evaluation as before. Closes and reminders are not
  grouped.
- **`missing: true`** on a tracker's entry marks a thing known to be gone. Every
  new fix on it is announced once at `interrupt`, whoever reported it and
  wherever it is, and that is its only alert. A missing tracker raises no
  `stale` and gets no reminders; `left-zone` and `stranger-ping` are not
  evaluated for it. A condition of those rules already open when the flag is
  seen is closed silently. The newest fix when the flag is first seen is the
  baseline: only fixes after it are announced.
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
| `trackers.fixes` | one row per distinct fix: `tracker_id`, `fix_at`, `latitude`, `longitude`, `accuracy_meters`, `reported_by`, `source` (`poll` or `history`), `observed_at` (when we first saw it), `details JSONB` (the provider's allowlisted extras); unique on `(tracker_id, fix_at)` |
| `trackers.conditions` | one row per `(tracker_id, rule)` opening: `opened_at`, `announced_at`, `last_reminded_at`, `closed_at`, the fix that opened it, and `announced_fix_id`, the fix the last announcement was about, and `decision JSONB`, the inputs a `stranger-ping` opened on (null for other rules and for rows opened before it existed). A `missing` flag is kept as a `missing` row here, open while the flag is set |
| `trackers.provider_state` | one row per provider: the stable client id |
| `trackers.own_reporters` | one row per `(provider, reporter_id)` seen on a reporting device's own fix, with the tracker it came from and `first_seen_at` |
| `trackers.location_asks` | one row per `(fix_id, request_id)`: the location requests made before alarming on that fix, and `asked_at` |

`trackers.trackers` also holds `is_reporter`.

Fixes are never pruned by the module, and never updated except where the poll's
report replaces a history fix at the same time. At one row per movement this is
small for years.

## Configuration

Every value arrives through the host's env schema as `trackersConfig`. The
package reads no environment itself.

| Setting | Meaning | Default |
| --- | --- | --- |
| `TRACKERS_TILE_EMAIL`, `TRACKERS_TILE_PASSWORD` | the vendor account. Both or the provider is off | unset |
| `TRACKERS_POLL_MINUTES` | poll interval | 5 |
| `TRACKERS_HISTORY_HOURS` | how often to fill gaps from vendor history; 0 is off | 6 |
| `TRACKERS_RULES_FILE` | path to the instance's rules file | unset |
| `TRACKERS_DISABLE_SYNC` | keep the routes, stop the poll | false |
| `TRACKERS_MAP_TILE_URL` | the street tile server for the admin map, a `{z}/{x}/{y}` URL template | OpenStreetMap's standard tile server |
| `TRACKERS_MAP_TILE_ATTRIBUTION` | that server's attribution, shown on the map. Set it with the URL | OpenStreetMap's attribution |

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
    { "match": { "name": "EXAMPLE keys" }, "staleHours": 72, "ceilingMeters": 40 },
    { "match": { "name": "EXAMPLE car" }, "ceilingMeters": 200 },
    { "match": { "name": "EXAMPLE suitcase" }, "strangerPing": false },
    { "match": { "name": "EXAMPLE scooter" }, "missing": true }
  ],
  "defaults": {
    "remindHours": 24, "defaultAccuracyMeters": 150, "ceilingMeters": 75,
    "anchorFixes": 5, "closeFixes": 2, "clusterMeters": 150, "breakRun": 3,
    "ignoreWeakOwnFixes": true, "weakRssi": -88, "weakDropDb": 10,
    "weakWindowMinutes": 30, "movingSpeed": 1, "withOwner": true, "withOwnerMeters": 75,
    "withOwnerMinutes": 15, "withOwnerSpeed": 5, "withOwnerSpeedFactor": 1.5,
    "withOwnerSpeedCap": 45, "withOwnerSpeedSeconds": 120, "withOwnerHoldMinutes": 5,
    "newestOwnMinutes": 30
  }
}
```

`match` is by the vendor's tracker name or id. The file is read at boot and on
each poll when its modification time changes, so a threshold change needs no
restart. A file that fails to parse keeps the last good rules and sends one
`notice`.

## HTTP surface

Read-only, for the agent and the admin UI.

- `GET /trackers`: every tracker with its newest fix, its age, that fix's
  `reporter_class`, its open conditions, and whether it is `watched` and
  `is_reporter`; plus `map`, the tile server's URL and attribution.
- `GET /trackers/:id/fixes?since=&until=&limit=`: the log, newest first, each
  fix with its `reported_by`, its `reporter_class` (`own`, `other` or
  `unknown`) and `details`.
- `GET /trackers/:id/estimate?since=`: where the thing probably is. See below.
- `GET /trackers/motion`: for every tracker with a fix in the last hour, in one
  call, whether it is moving and, when it is, its speed, heading and trail.
  See "Moving, and its trail".
- `GET /trackers/conditions?open=true`: open and recent conditions, each with its `decision`.

## Where it probably is

A thing that is not with its owner is found by strangers driving past, so its
recent fixes scatter around it, stretched along the street it is on and the
nearest cross street. One fix says little. The cluster says where it is.

`GET /trackers/:id/estimate` answers from the **episode**, found by walking back
from the newest fix over the newest 500 (since `since`, when given):

1. The cluster starts with the newest fix.
2. A fix **fits** when its distance from the cluster's center (the weighted
   geometric median of the fixes kept so far) is at most
   `max(clusterMeters, 3 × its accuracy)`. A fix with no accuracy earns no
   allowance and must lie within `clusterMeters`.
3. A fix that does not fit is **skipped** as a stray, and the walk goes on.
4. `breakRun` consecutive non-fitting fixes end the walk. They and everything
   older are **cut**: nothing at or before them is used.
5. An own fix always ends the walk: it is used if it fits. When the newest fix
   is itself own, the estimate is that fix alone: the owner's phone was beside
   it.
6. A **weak trailing** own fix (see "Whose phone reported it"), judged against
   the own fixes in the same window, is skipped like a stray, whether it fits or
   not, and the walk goes on. It neither ends the walk nor starts it: when the
   newest fix is weak trailing, the cluster starts with the newest fix that is
   not. It does not count toward `breakRun`; a weak trailing fix among strays
   that reach `breakRun` is cut with them. Off when `ignoreWeakOwnFixes` is
   false.

`clusterMeters` (default 150) and `breakRun` (default 3) are set in the rules
file's `defaults` or per tracker, and so are the weak trailing settings. So two
clusters well apart in time give the newer one, and an old resting place does
not pull on a new one.

- The estimate is the weighted geometric median of the fixes used. A fix's
  weight is `1 / max(accuracy, 10)^2`, so a tight fix counts for more and no
  single fix dominates. The median, not the mean, so one far-off fix does not
  drag it.
- It returns the point, `basis`, the radius that holds half of the fixes used,
  `episode_start` (the oldest fix used or skipped), the newest fix time, the
  counts `used` and `skipped`, and the ids of each (`used_fix_ids`,
  `skipped_fix_ids`). Every other fix in the window was cut. `weak_fix_ids`
  lists the skipped fixes that were skipped as weak trailing own fixes; each
  is also in `skipped_fix_ids`. The newest fix time stays the newest fix in
  the window, even when that fix was skipped as weak trailing.
- Fewer than three fixes used gives the newest fix and says so
  (`basis: "newest"`). An own newest fix says `basis: "own"`. Here the newest
  fix is the one the walk started from, which is past any weak trailing own
  fixes newer than it.

## Moving, and its trail

A fix's position is the reporting phone's, so a parked thing heard by phones
passing on the street throws fixes tens of meters apart, minutes apart. That
scatter must not read as movement. The module calls a tracker **moving** only
when its fixes could not all have come from one spot, using the same circles
the `stranger-ping` test uses: each fix's **bound** (see "The bound", with the
tracker's `ceilingMeters`) is how far the phone may have been from the tracker.

`GET /trackers/motion` reads, in one query, the fixes of every tracker from the
last hour (at most 300 per tracker, newest first), and answers per tracker:

1. **The fixes considered** are that hour's fixes, `poll` and `history` alike,
   less the weak trailing own fixes (see "Whose phone reported it", judged
   against the own fixes in the same hour, with the tracker's settings; none
   are dropped when `ignoreWeakOwnFixes` is false). The newest of them is N.
2. Two fixes E and F, F the newer, are **apart** when all of these hold:
   - F is at most 15 minutes newer than E;
   - their distance is more than `bound(E) + bound(F)`: no single spot lies
     within both circles, so the tracker was in two places;
   - that distance over the time between them is at most 70 meters per second
     (about 157 mph). A pair farther apart than that is a phone's stale
     position, not travel.
3. The tracker is **moving** when N is at most 15 minutes old, and there is a
   fix E before N such that N **and at least one other fix between E and N**
   are each apart from E. Two fixes are required, not one, because a single
   report from a phone with a stale position can sit anywhere: the estimate
   skips such a stray, and so does this test. An own fix needs the same
   corroboration, because an owner's phone also reports from a stale position
   at times.

   The cost: a tracker starts to read as moving on its second fix away from
   where it was, and an item that has stopped keeps reading as moving until
   its fixes from before the stop are more than 15 minutes older than N, so
   for up to about 15 minutes. A tracker whose fixes are all from one spot,
   however many phones passed it and however far apart within their bounds,
   is never moving.
4. For a moving tracker, over the **speed window**, the fixes considered no
   more than 15 minutes older than N, with S the oldest of them:
   - **Speed**: when any own fix in the window that came from the poll carries
     a `speed` of 0 or more (the owner's phone, travelling with it), the mean
     of those speeds, and `speed_source: "own-phone"`. Otherwise the distance
     from S to N over the time between them, and `speed_source: "fixes"`. An
     other fix's `speed` is never used: it is a stranger's phone, which may be
     passing the thing rather than carrying it. The straight line from S to N
     is the smoothing: it ignores the zigzag that scatter puts between them,
     and errs low on a curving route.
   - **Heading**: the initial bearing from S to N in degrees clockwise from
     north, 0 to 360.
   - **Trail**: every fix considered, oldest first.
5. A tracker that is not moving has a null speed, source and heading, and an
   empty trail.

The response: `at` (the server's now), `window_minutes` (60), and `trackers`,
one entry per tracker with a fix in the window, each with `tracker_id`,
`name`, `moving`, `speed_mps`, `speed_source`, `heading_degrees`,
`newest_fix_at` (N's time; null when every fix in the hour was dropped as weak
trailing), and `trail`, each point with its `id`, `fix_at`, `latitude`,
`longitude` and `reporter_class`. The constants (60 minutes, 15 minutes,
70 m/s, 300 fixes) are fixed in code; the bound's ceiling and the weak trailing
settings come from the rules file as everywhere else.

## The map screen

The admin UI has a **Trackers** screen, because the vendor's apps show one fix
at a time and the scatter is the information.

- A list of trackers: watched ones first, then the rest folded away. Each row
  shows the name, the newest fix's age, who reported it, and open conditions.
- Picking a tracker draws its episode on a street map: one dot per fix, own and
  other in two colors, a ring for each fix's accuracy, and older fixes fainter.
  Fixes the estimate used are drawn solid; skipped and cut fixes are hollow.
  The estimate is drawn as its own marker with its half-radius.
- A time control widens or narrows the window: this episode, 24 hours, 7 days,
  30 days, all. Hovering or tapping a dot gives its time, accuracy and class.
- An "everything" view puts each watched tracker's estimate on one map.
- **A moving tracker leaves a trail.** On the single-tracker map (for that
  tracker) and on the everything map (for each watched tracker), a tracker the
  motion route calls moving is drawn with:
  - its trail: a line through the trail's points in time order, one segment
    per pair of consecutive points;
  - direction that does not rest on color: a chevron pointing the way of
    travel at the middle of each segment long enough on screen to hold one, a
    line that widens toward the newest point, and an arrow at N rotated to the
    heading;
  - a pill just above the arrow (clear of the everything map's name label to
    its right) with the speed in miles per hour, rounded to a
    whole number ("23 mph"), light text on a dark fill.

  **Each segment ages on its own.** A segment is as old as the older of its two
  fixes, and its opacity (line and chevron alike) is `1 - age / 60 minutes`,
  clamped to 0 to 1: the newest segment is the most opaque, each older one is
  fainter, and one whose older fix is an hour old is gone. A point older than
  an hour is not drawn. The opacity is worked out from the browser's clock and
  redrawn on a timer (every 15 seconds), so the trail keeps fading while the
  page is open, between fetches. The screen refetches the motion route every
  minute; the moving decision and the speed are the server's as of that fetch.
  A tracker that is not moving draws no trail, no arrow and no pill. The view
  widens to take in a trail when the trail first appears (the page opens, a
  tracker starts moving, or the fixes refit the view), and never on a redraw or
  a refetch, so a map the user has panned stays where it was put.
- It reads only the routes above. It works on a phone screen.
- Street tiles come from a public tile server, named in config with its
  attribution (`TRACKERS_MAP_TILE_URL`, `TRACKERS_MAP_TILE_ATTRIBUTION`), and
  the page shows that attribution.

## Out of scope

- Ringing a tracker, marking one lost.
- Guessing a cause. The module reports quiet and movement, not theft.
- A local Bluetooth presence listener. It is the better signal for "is it still
  at home" and is the reason the provider seam exists. It gets its own spec.

## Principles

- **Alert on the absence of success.** The module exists because a vendor did
  not. Its own poller is held to the same rule through the heartbeat.
- **Interrupts are earned.** One interrupt per departure, reminders at `notice`.
  `stranger-ping` and `missing` interrupt more than once, and only when the
  thing has moved again.
- **Degrade, don't fail.** Missing credentials, a missing rules file or a
  missing notifier each turn off one capability and say so at boot.
- **The toolkit is generic; the instance is private.** Accounts, trackers and
  places live in env values and one instance file.
