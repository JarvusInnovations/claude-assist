/**
 * With the owner: the owner's own devices (the location module) and asking
 * them first. specs/modules/trackers.md, "With the owner", "The owner's own
 * devices" and "Asking first".
 *
 * The location module is a stand-in for core's LocationService: no database,
 * no network. Every id, name and coordinate is invented.
 */

import { describe, expect, it } from 'bun:test';
import type {
  LocationDevice,
  LocationPosition,
  LocationPositionListener,
  LocationRequest,
  LocationService,
  NotifyInput,
} from '@jarvus/claude-assist-core';
import { ConditionEngine, LOCATION_ASK_REASON } from './conditions.js';
import { AskFollowUp } from './index.js';
import { MemoryTrackerStore } from './memory-store.js';
import { parseRules } from './rules-file.js';
import { at, north, silentLog } from './test-helpers.js';
import type { TrackerRuleEntry } from './types.js';

const OWN = 'fake-own-phone';
const STRANGER = 'fake-stranger-phone';
const MINUTE = 60_000;
const SECOND = 1000;
const F = at(1);
const after = (base: Date, ms: number) => new Date(base.getTime() + ms);

const DEVICE_A = '00000000-0000-4000-8000-00000000000a';
const DEVICE_B = '00000000-0000-4000-8000-00000000000b';

/** A stand-in location module over a clock the test moves. */
class FakeLocation implements LocationService {
  readonly registered: Array<{ device_id: string; name: string; canAsk: boolean }> = [];
  readonly positions: LocationPosition[] = [];
  readonly made: Array<LocationRequest & { answered_at: Date | null; position_id: string | null }> = [];
  requestCalls = 0;
  devicesCalls = 0;
  /** When set, request() never comes back (a hung push service). */
  hang = false;
  /** Called after requests() has read the states, before they are returned. */
  afterRequestsRead: (() => void) | null = null;
  private readonly listeners = new Set<LocationPositionListener>();
  private seq = 0;

  constructor(
    readonly clock: { now: Date },
    readonly requestSeconds = 60
  ) {}

  add(deviceId: string, name: string, canAsk = true) {
    this.registered.push({ device_id: deviceId, name, canAsk });
  }

  /** A position of a device `meters` north of 0,0 at `when`; answers `requestId` when given. */
  report(
    deviceId: string,
    when: Date,
    meters: number,
    requestId: string | null = null,
    speedMps: number | null = null
  ): LocationPosition {
    const p: LocationPosition = {
      id: `fake-position-${++this.seq}`,
      device_id: deviceId,
      at: when,
      latitude: north(meters),
      longitude: 0,
      accuracy_meters: 10,
      altitude_meters: null,
      speed_mps: speedMps,
      heading_degrees: null,
      trigger: requestId ? 'request' : 'periodic',
      request_id: requestId,
      received_at: this.clock.now,
    };
    this.positions.push(p);
    const r = requestId ? this.made.find((x) => x.id === requestId) : undefined;
    if (r && !r.answered_at) {
      r.answered_at = this.clock.now;
      r.position_id = p.id;
    }
    for (const l of this.listeners) l(p);
    return p;
  }

  private status(r: (typeof this.made)[number]): LocationRequest {
    const status = r.answered_at
      ? 'answered'
      : this.clock.now.getTime() < r.expires_at.getTime()
        ? 'pending'
        : 'timed_out';
    return { ...r, status };
  }

  async devices(): Promise<LocationDevice[]> {
    this.devicesCalls++;
    return this.registered.map((d) => ({
      device_id: d.device_id,
      name: d.name,
      platform: 'android',
      push_kind: d.canAsk ? 'fcm' : null,
      can_ask: d.canAsk,
      registered_at: at(0),
      latest: this.positions.filter((p) => p.device_id === d.device_id).sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null,
    }));
  }

  async nearest(deviceId: string, when: Date, withinSeconds: number): Promise<LocationPosition | null> {
    const t = when.getTime();
    const mine = this.positions
      .filter((p) => p.device_id === deviceId && Math.abs(p.at.getTime() - t) <= withinSeconds * 1000)
      .sort((a, b) => Math.abs(a.at.getTime() - t) - Math.abs(b.at.getTime() - t));
    return mine[0] ?? null;
  }

  async latest(deviceId: string): Promise<LocationPosition | null> {
    return (await this.devices()).find((d) => d.device_id === deviceId)?.latest ?? null;
  }

  async position(id: string): Promise<LocationPosition | null> {
    return this.positions.find((p) => p.id === id) ?? null;
  }

  async request(reason: string): Promise<LocationRequest[]> {
    this.requestCalls++;
    if (this.hang) return new Promise(() => {});
    const out: LocationRequest[] = [];
    for (const d of this.registered.filter((x) => x.canAsk)) {
      const pending = this.made.find((r) => r.device_id === d.device_id && this.status(r).status === 'pending');
      if (pending) {
        out.push(this.status(pending));
        continue;
      }
      const r = {
        id: `00000000-0000-4000-9000-${String(++this.seq).padStart(12, '0')}`,
        device_id: d.device_id,
        reason,
        sent_at: this.clock.now,
        expires_at: after(this.clock.now, this.requestSeconds * SECOND),
        answered_at: null,
        position_id: null,
        error: null,
        status: 'pending' as const,
      };
      this.made.push(r);
      out.push(this.status(r));
    }
    return out;
  }

  async requests(ids: string[]): Promise<LocationRequest[]> {
    const states = this.made.filter((r) => ids.includes(r.id)).map((r) => this.status(r));
    const after = this.afterRequestsRead;
    this.afterRequestsRead = null;
    after?.();
    return states;
  }

  on(_event: 'position', listener: LocationPositionListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
}

interface SetupOptions {
  entry?: Partial<TrackerRuleEntry>;
  askTimeoutMs?: number;
  /** Register the location module at all. */
  location?: boolean;
  /** A vendor reporting phone live 4 minutes before F, 3 km from the fix: the vendor hold applies. */
  vendorPending?: boolean;
}

async function setup({ entry = {}, location: withLocation = true, vendorPending = false, askTimeoutMs }: SetupOptions = {}) {
  const clock = { now: F };
  const store = new MemoryTrackerStore();
  const sent: NotifyInput[] = [];
  const location = new FakeLocation(clock);
  location.add(DEVICE_A, 'phone-a');
  const asked: Array<{ trackerId: string; requests: LocationRequest[] }> = [];
  const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, silentLog, {
    location: withLocation ? location : null,
    onAsked: (trackerId, requests) => void asked.push({ trackerId, requests }),
    ...(askTimeoutMs !== undefined ? { askTimeoutMs } : {}),
  });
  const phone = await store.upsertTracker(
    { provider: 'tile', providerTrackerId: 'phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true },
    at(0)
  );
  await store.learnOwnReporter('tile', OWN, phone.id, at(0));
  const tag = await store.upsertTracker(
    { provider: 'tile', providerTrackerId: 'tag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false },
    at(0)
  );
  const rules = parseRules({
    trackers: [{ match: { name: 'EXAMPLE bag' }, staleHours: 10_000, ...entry }],
    defaults: { remindHours: 24 },
  });
  const tagFix = (when: Date, meters: number, by: string | null, observedAt = when) =>
    store.insertFix(
      tag.id,
      { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 500, reportedBy: by, details: {} },
      observedAt
    );
  const phoneFix = (when: Date, meters: number) =>
    store.insertFix(
      phone.id,
      { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 300, reportedBy: OWN, details: {} },
      when
    );
  /** Evaluate with the clock at `when`. */
  const run = async (when: Date) => {
    clock.now = when;
    return engine.evaluate(await store.listTrackers(), rules, when);
  };
  const pings = () => store.conditions.filter((c) => c.rule === 'stranger-ping');
  const openPings = () => pings().filter((c) => c.closed_at === null);
  await tagFix(at(0), 0, OWN); // the anchor
  if (vendorPending) await phoneFix(after(F, -4 * MINUTE), 3800);
  return { clock, store, sent, location, engine, asked, tag, rules, tagFix, phoneFix, run, pings, openPings };
}

describe('the owner’s own devices in the with-owner test', () => {
  it('a registered device’s stored position next to the stranger fix keeps it quiet, with no ask', async () => {
    const s = await setup();
    s.location.report(DEVICE_A, after(F, -2 * MINUTE), 820);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 30 * MINUTE));
    expect(s.pings()).toHaveLength(0);
    expect(s.location.requestCalls).toBe(0);
  });

  it('a device position closes an open stranger-ping, with the with-owner notice', async () => {
    const s = await setup({ entry: { withOwnerAsk: false } });
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.openPings()).toHaveLength(1);
    s.location.report(DEVICE_A, after(F, 1 * MINUTE), 790);
    await s.run(after(F, 1 * MINUTE));
    expect(s.openPings()).toHaveLength(0);
    expect(s.sent.at(-1)!.title).toBe('EXAMPLE bag: reported next to one of your own phones');
  });
});

describe('asking first', () => {
  it('asks when the test fails, holds while pending, and stays quiet when the answer passes', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.location.requestCalls).toBe(1);
    expect(s.location.made.map((r) => r.reason)).toEqual([LOCATION_ASK_REASON]);
    expect(s.store.locationAskRows.map((a) => a.request_id)).toEqual(s.location.made.map((r) => r.id));
    expect(s.asked).toHaveLength(1);
    expect(s.pings()).toHaveLength(0);

    s.clock.now = after(F, 5 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 815, s.location.made[0]!.id);
    await s.run(after(F, 5 * SECOND));
    await s.run(after(F, 2 * MINUTE)); // after the request's time, still quiet
    await s.run(after(F, 30 * MINUTE));
    expect(s.pings()).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  it('an answer far away opens at once on the answer, without waiting for the vendor hold', async () => {
    const s = await setup({ vendorPending: true });
    // Wired as the plugin wires it: the answering position evaluates the tracker.
    const follow = new AskFollowUp(s.store, { current: async () => s.rules }, silentLog, () => s.clock.now);
    follow.engine = s.engine;
    s.location.on('position', (p) => {
      if (p.request_id) void follow.answered(p.request_id);
    });

    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.pings()).toHaveLength(0);

    s.clock.now = after(F, 4 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 9000, s.location.made[0]!.id);
    await follow.answered(s.location.made[0]!.id); // settle the listener's evaluation
    expect(s.openPings()).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.priority).toBe('interrupt');
    expect(s.openPings()[0]!.opened_at).toEqual(after(F, 4 * SECOND));
  });

  it('an answer from a phone driving at 30 m/s, 900 m off and 25 s after the fix, keeps it quiet', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    s.clock.now = after(F, 25 * SECOND);
    // 75 + max(5, 1.5 * 30) * 25 = 1200 m allowed
    s.location.report(DEVICE_A, s.clock.now, 1700, s.location.made[0]!.id, 30);
    await s.run(s.clock.now);
    await s.run(after(F, 30 * 60 * SECOND));
    expect(s.pings()).toHaveLength(0);
  });

  it('the same answer from a phone at rest opens, as before', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    s.clock.now = after(F, 25 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 1700, s.location.made[0]!.id, 0);
    await s.run(s.clock.now);
    expect(s.pings()).toHaveLength(1); // 75 + 5 * 25 = 200 m allowed
  });

  it('a device’s stored position carries its speed into the test', async () => {
    const s = await setup({ entry: { withOwnerAsk: false } });
    s.location.report(DEVICE_A, after(F, -20 * SECOND), 1500, null, 32);
    await s.tagFix(F, 800, STRANGER); // 700 m off; 75 + 48 * 20 = 1035 m allowed
    await s.run(F);
    await s.run(after(F, 30 * 60 * SECOND));
    expect(s.pings()).toHaveLength(0);
  });

  it('an answer evaluates every tracker it was asked for together: one push for both', async () => {
    const s = await setup();
    const keys = await s.store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'tag-2', name: 'EXAMPLE keys', kind: 'TILE', isReporter: false },
      at(0)
    );
    const keysFix = (when: Date, meters: number, by: string) =>
      s.store.insertFix(
        keys.id,
        { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 500, reportedBy: by, details: {} },
        when
      );
    await keysFix(at(0), 0, OWN);
    const rules = parseRules({
      trackers: [
        { match: { name: 'EXAMPLE bag' }, staleHours: 10_000 },
        { match: { name: 'EXAMPLE keys' }, staleHours: 10_000 },
      ],
      defaults: { remindHours: 24 },
    });
    const follow = new AskFollowUp(s.store, { current: async () => rules }, silentLog, () => s.clock.now);
    follow.engine = s.engine;

    await s.tagFix(F, 800, STRANGER);
    await keysFix(F, 805, STRANGER);
    await s.engine.evaluate(await s.store.listTrackers(), rules, F);
    expect(s.pings()).toHaveLength(0);
    expect(s.location.made).toHaveLength(1); // the keys' ask joined the bag's request

    s.clock.now = after(F, 4 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 9000, s.location.made[0]!.id, 0);
    await follow.answered(s.location.made[0]!.id);
    expect(s.pings()).toHaveLength(2);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({
      priority: 'interrupt',
      title: 'EXAMPLE bag and EXAMPLE keys: another phone reported them away from their anchors',
    });
  });

  it('no answer within requestSeconds falls back to the vendor hold, then opens', async () => {
    const s = await setup({ vendorPending: true });
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 30 * SECOND)); // pending
    expect(s.pings()).toHaveLength(0);
    await s.run(after(F, 61 * SECOND)); // timed out: the vendor phone is still pending
    expect(s.pings()).toHaveLength(0);
    await s.run(after(F, 4 * MINUTE));
    expect(s.pings()).toHaveLength(0);
    await s.run(after(F, 5 * MINUTE)); // withOwnerHoldMinutes since the fix was stored
    expect(s.pings()).toHaveLength(1);
    expect(s.location.requestCalls).toBe(1);
  });

  it('no answer and no vendor phone pending: opens when the request times out', async () => {
    const s = await setup();
    // The device was live 3 minutes before the fix, which would hold if nothing were asked.
    s.location.report(DEVICE_A, after(F, -3 * MINUTE), 5000);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 59 * SECOND));
    expect(s.pings()).toHaveLength(0);
    await s.run(after(F, 61 * SECOND));
    expect(s.pings()).toHaveLength(1);
    // The alert says the phone was asked and did not answer, and the condition keeps it.
    expect(s.pings()[0]!.decision).toMatchObject({ ask: { status: 'no-answer', requests: 1 }, with_owner: 'no' });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('Your phone was asked for its position before this alert and did not answer.');
  });

  it('an answer that does not pass opens without the no-answer line', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    s.clock.now = after(F, 5 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 5000, s.location.made[0]!.id);
    await s.run(after(F, 5 * SECOND));
    expect(s.pings()).toHaveLength(1);
    expect(s.pings()[0]!.decision).toMatchObject({ ask: { status: 'answered', requests: 1 } });
    expect(s.sent[0]!.body).not.toContain('did not answer');
  });

  it('the timer evaluates the tracker when the request’s pending time ends', async () => {
    const s = await setup();
    const short = new FakeLocation(s.clock, 0.05);
    short.add(DEVICE_A, 'phone-a');
    const follow = new AskFollowUp(s.store, { current: async () => s.rules }, silentLog, () => s.clock.now);
    const engine = new ConditionEngine(s.store, { send: async (i) => void s.sent.push(i) }, silentLog, {
      location: short,
      onAsked: (trackerId, requests) => follow.scheduleEnd(trackerId, requests),
    });
    follow.engine = engine;
    await s.tagFix(F, 800, STRANGER);
    s.clock.now = F;
    await engine.evaluate(await s.store.listTrackers(), s.rules, F);
    expect(s.pings()).toHaveLength(0);
    s.clock.now = after(F, 2 * SECOND); // past the stand-in's 50 ms request time
    await new Promise((r) => setTimeout(r, 1300));
    expect(s.pings()).toHaveLength(1);
    follow.stop();
  });

  it('trackers whose timers end at the same moment share one timer and one evaluation', async () => {
    const s = await setup();
    const calls: Array<string[]> = [];
    const follow = new AskFollowUp(s.store, { current: async () => s.rules }, silentLog, () => s.clock.now);
    follow.engine = {
      evaluate: async (_t: unknown, _r: unknown, _n: unknown, only?: ReadonlySet<string>) => {
        calls.push([...(only ?? [])].sort());
        return { opened: 0, closed: 0, reminded: 0, notified: 0 };
      },
    } as unknown as ConditionEngine;
    const request = {
      id: 'r',
      device_id: DEVICE_A,
      reason: LOCATION_ASK_REASON,
      sent_at: s.clock.now,
      expires_at: s.clock.now, // ended: the timer fires after the 1 s slack
      answered_at: null,
      position_id: null,
      error: null,
      status: 'pending' as const,
    };
    follow.scheduleEnd('tracker-a', [request]);
    follow.scheduleEnd('tracker-b', [request]);
    await new Promise((r) => setTimeout(r, 1300));
    expect(calls).toEqual([['tracker-a', 'tracker-b']]);
    follow.stop();
  });

  it('the same fix evaluated twice asks once, across a restart too', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 10 * SECOND));
    const restarted = new ConditionEngine(s.store, { send: async () => {} }, silentLog, { location: s.location });
    s.clock.now = after(F, 20 * SECOND);
    await restarted.evaluate(await s.store.listTrackers(), s.rules, s.clock.now);
    await s.run(after(F, 2 * MINUTE));
    expect(s.location.requestCalls).toBe(1);
    expect(s.store.locationAskRows).toHaveLength(1);
  });

  it('a new fix is asked about again', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 2 * MINUTE)); // timed out: opens
    expect(s.openPings()).toHaveLength(1);
    const F2 = at(2);
    await s.tagFix(F2, 2000, STRANGER); // moved: would re-announce
    await s.run(F2);
    expect(s.location.requestCalls).toBe(2);
    expect(s.sent).toHaveLength(1); // held for the answer
    s.clock.now = after(F2, 3 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 9000, s.location.made.at(-1)!.id);
    await s.run(after(F2, 3 * SECOND));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]!.title).toBe('EXAMPLE bag: reported again, moved, 2000 m from its anchor');
  });

  it('does not ask when every device that can be asked already has a position at or after the fix', async () => {
    const s = await setup();
    s.location.report(DEVICE_A, after(F, 1 * MINUTE), 6000);
    await s.tagFix(F, 800, STRANGER);
    await s.run(after(F, 1 * MINUTE));
    expect(s.location.requestCalls).toBe(0);
    expect(s.pings()).toHaveLength(1);
  });

  it('does not ask when no device can be asked; that device’s positions still count', async () => {
    const s = await setup();
    s.location.registered.length = 0;
    s.location.add(DEVICE_B, 'tablet-b', false);
    s.location.report(DEVICE_B, after(F, -1 * MINUTE), 810);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.location.requestCalls).toBe(0);
    expect(s.pings()).toHaveLength(0);
  });

  it('withOwnerAsk: false asks nothing and still uses registered devices’ stored positions', async () => {
    const entry = { withOwnerAsk: false };
    const quiet = await setup({ entry });
    quiet.location.report(DEVICE_A, after(F, -2 * MINUTE), 830);
    await quiet.tagFix(F, 800, STRANGER);
    await quiet.run(F);
    expect(quiet.location.requestCalls).toBe(0);
    expect(quiet.pings()).toHaveLength(0);

    const loud = await setup({ entry });
    await loud.tagFix(F, 800, STRANGER);
    await loud.run(F);
    expect(loud.location.requestCalls).toBe(0);
    expect(loud.pings()).toHaveLength(1);
    const viaDefaults = await setup();
    const rules = parseRules({
      trackers: [{ match: { name: 'EXAMPLE bag' }, staleHours: 10_000 }],
      defaults: { withOwnerAsk: false },
    });
    await viaDefaults.tagFix(F, 800, STRANGER);
    await viaDefaults.engine.evaluate(await viaDefaults.store.listTrackers(), rules, F);
    expect(viaDefaults.location.requestCalls).toBe(0);
    expect(viaDefaults.pings()).toHaveLength(1);
  });

  it('withOwner: false asks nothing and leaves the devices out', async () => {
    const s = await setup({ entry: { withOwner: false } });
    s.location.report(DEVICE_A, after(F, -2 * MINUTE), 820);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.location.requestCalls).toBe(0);
    expect(s.pings()).toHaveLength(1);
  });

  it('does not ask about a fix older than withOwnerMinutes: no answer could count', async () => {
    const s = await setup();
    // The vendor reported F late: the poll stores it 16 minutes after its fix time.
    await s.tagFix(F, 800, STRANGER, after(F, 16 * MINUTE));
    await s.run(after(F, 16 * MINUTE));
    expect(s.location.requestCalls).toBe(0);
    expect(s.pings()).toHaveLength(1);

    // At exactly withOwnerMinutes it still asks.
    const edge = await setup();
    await edge.tagFix(F, 800, STRANGER, after(F, 15 * MINUTE));
    await edge.run(after(F, 15 * MINUTE));
    expect(edge.location.requestCalls).toBe(1);
  });

  it('tests the answering position itself: a nearer-in-time position cannot hide a passing answer', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.location.requestCalls).toBe(1);
    // A periodic position 10 s after F, far away (the nearest in time), then the answer 60 s after F, next to it.
    s.location.report(DEVICE_A, after(F, 10 * SECOND), 5000);
    s.clock.now = after(F, 60 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 820, s.location.made[0]!.id);
    await s.run(after(F, 60 * SECOND));
    await s.run(after(F, 30 * MINUTE));
    expect(s.pings()).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  it('a passing answer to a re-announce ask closes the open condition', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 2 * MINUTE)); // timed out: opens
    expect(s.openPings()).toHaveLength(1);
    const F2 = at(2);
    await s.tagFix(F2, 2000, STRANGER);
    await s.run(F2);
    s.location.report(DEVICE_A, after(F2, 30 * SECOND), 9000); // nearer in time, far
    s.clock.now = after(F2, 90 * SECOND);
    s.location.report(DEVICE_A, s.clock.now, 2010, s.location.made.at(-1)!.id);
    await s.run(after(F2, 90 * SECOND));
    expect(s.openPings()).toHaveLength(0);
    expect(s.sent.at(-1)!.title).toBe('EXAMPLE bag: reported next to one of your own phones');
  });

  it('an answer stored between reading the asks and reading the positions does not open an alarm', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    s.clock.now = after(F, 5 * SECOND);
    // The answer lands just after the asks are read as pending.
    s.location.afterRequestsRead = () => void s.location.report(DEVICE_A, after(F, 5 * SECOND), 815, s.location.made[0]!.id);
    await s.run(after(F, 5 * SECOND));
    await s.run(after(F, 2 * MINUTE));
    expect(s.pings()).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  it('a location module that does not send in time counts as nothing asked', async () => {
    const s = await setup({ askTimeoutMs: 50 });
    s.location.hang = true;
    await s.tagFix(F, 800, STRANGER);
    const started = Date.now();
    await s.run(F);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(s.location.requestCalls).toBe(1);
    expect(s.store.locationAskRows).toHaveLength(0);
    expect(s.pings()).toHaveLength(1);
  });

  it('reads the owner’s devices only for a fix that could alarm or an open condition', async () => {
    const s = await setup();
    await s.tagFix(F, 40, STRANGER); // within jitter of the anchor: nothing to decide
    await s.run(F);
    await s.tagFix(at(2), 0, OWN);
    await s.run(at(2));
    expect(s.location.devicesCalls).toBe(0);
    expect(s.pings()).toHaveLength(0);
  });

  it('without the location module: nothing is asked and it opens as before', async () => {
    const s = await setup({ location: false });
    s.location.report(DEVICE_A, after(F, -2 * MINUTE), 820); // not visible to the engine
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.location.requestCalls).toBe(0);
    expect(s.pings()).toHaveLength(1);
  });
});
