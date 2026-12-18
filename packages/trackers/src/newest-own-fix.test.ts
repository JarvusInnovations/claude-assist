/**
 * stranger-ping: the newest own fix (specs/modules/trackers.md, "Rules and
 * alerts", "The newest own fix") and the decision an opened condition keeps.
 *
 * No database, no network. Every id, name and coordinate is invented.
 */

import { describe, expect, it } from 'bun:test';
import type { LocationService, NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine, newestCountedOwnFix, newestOwnTest, type OpenDecision } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { parseRules } from './rules-file.js';
import { at, north, silentLog } from './test-helpers.js';
import type { FixRow, TrackerRuleEntry } from './types.js';
import { weakFixSettings } from './weak-fix.js';

const OWN = 'fake-own-phone';
const STRANGER = 'fake-stranger-phone';
const MINUTE = 60_000;
/** The stranger's fix: one hour in. */
const F = at(1);
const min = (m: number) => new Date(F.getTime() + m * MINUTE);

/** A location module with one device that can be asked and never answers. */
function silentLocation() {
  const calls = { request: 0 };
  const location = {
    devices: async () => [
      {
        device_id: '00000000-0000-4000-8000-00000000000a',
        name: 'phone-a',
        platform: 'android',
        push_kind: 'fcm',
        can_ask: true,
        registered_at: at(0),
        latest: null,
      },
    ],
    nearest: async () => null,
    latest: async () => null,
    position: async () => null,
    request: async () => {
      calls.request++;
      return [];
    },
    requests: async () => [],
    on: () => () => {},
  } as unknown as LocationService;
  return { location, calls };
}

async function setup(entry: Partial<TrackerRuleEntry> = {}, withLocation = false) {
  const store = new MemoryTrackerStore();
  const sent: NotifyInput[] = [];
  const loc = silentLocation();
  const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, silentLog, {
    location: withLocation ? loc.location : null,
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
  /** A fix `meters` north of 0,0 at `when`, with a signal reading and an accuracy. */
  const fix = (when: Date, meters: number, by: string, rssi: number, accuracy: number) =>
    store.insertFix(
      tag.id,
      { at: when, latitude: north(meters), longitude: 0, accuracyMeters: accuracy, reportedBy: by, details: { advertised_rssi: rssi } },
      when
    );
  /** An own fix as an owner's phone at rest reports one: strong, with a coarse cached accuracy. */
  const own = (when: Date, meters: number, rssi = -50) => fix(when, meters, OWN, rssi, 150);
  /** A stranger's phone right beside the tracker: strong and precise. */
  const stranger = (when: Date, meters: number) => fix(when, meters, STRANGER, -34, 11);
  const run = async (when: Date) => engine.evaluate(await store.listTrackers(), rules, when);
  const pings = () => store.conditions.filter((c) => c.rule === 'stranger-ping');
  const decision = () => pings()[0]!.decision as OpenDecision;
  return { store, sent, own, stranger, run, pings, decision, calls: loc.calls };
}

/**
 * The owner left the tracker at 0 m for a while, then carried it 500 m and
 * sat down with it: three own fixes at the old place, the two newest at the
 * new one, 26 and 22 minutes before the stranger's fix. The median of the
 * five is still at the old place.
 */
async function movedWithOwner(s: Awaited<ReturnType<typeof setup>>) {
  await s.own(min(-40), 0);
  await s.own(min(-34), 0);
  await s.own(min(-28), 0);
  await s.own(min(-26), 500);
  await s.own(min(-22), 500);
}

describe('stranger-ping: the newest own fix', () => {
  it('a stranger one meter from the two newest own fixes, with the median still at the old place: nothing opens, nothing is asked', async () => {
    const s = await setup({}, true);
    await movedWithOwner(s);
    await s.stranger(F, 501);
    await s.run(F);
    await s.run(min(10));
    expect(s.pings()).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
    expect(s.calls.request).toBe(0);
  });

  it('theft: a stranger far from the newest own fix still opens, and the decision says why', async () => {
    const s = await setup();
    await movedWithOwner(s);
    await s.stranger(F, 1500);
    await s.run(F);
    expect(s.pings()).toHaveLength(1);
    const d = s.decision();
    expect(d.anchor).toMatchObject({ kind: 'own', fixes: 5, distance_meters: 1500, bound_meters: 31, radius_meters: 15 });
    expect(d.newest_own).toMatchObject({ counted: true, age_seconds: 22 * 60, distance_meters: 1000, limit_meters: 46, within: false });
    expect(d.with_owner).toBe('no');
    expect(d.ask).toEqual({ status: 'off' });
    expect(JSON.stringify(d)).not.toMatch(/latitude|longitude/);
  });

  it('a stranger away from the old place and from the newest own fix opens as before', async () => {
    const s = await setup();
    await movedWithOwner(s);
    await s.stranger(F, 250);
    await s.run(F);
    expect(s.pings()).toHaveLength(1);
  });

  it('a newest own fix older than newestOwnMinutes does not count; raised, it does', async () => {
    const late = min(20); // 42 minutes after the newest own fix
    const s = await setup();
    await movedWithOwner(s);
    await s.stranger(late, 501);
    await s.run(late);
    expect(s.pings()).toHaveLength(1);
    expect(s.decision().newest_own).toMatchObject({ counted: false, reason: 'too-old', age_seconds: 42 * 60 });

    const t = await setup({ newestOwnMinutes: 45 });
    await movedWithOwner(t);
    await t.stranger(late, 501);
    await t.run(late);
    expect(t.pings()).toHaveLength(0);
  });

  it('a weak trailing newest own fix never counts: the test falls back to the newest one that is not weak', async () => {
    // The tracker stays at 0 m; the owner walks off and the phone hears it
    // faintly from 500 m. A stranger then reports beside the owner, not the tracker.
    const s = await setup();
    await s.own(min(-30), 0);
    await s.own(min(-25), 0);
    await s.own(min(-20), 0);
    await s.own(min(-10), 500, -95);
    await s.stranger(F, 501);
    await s.run(F);
    expect(s.pings()).toHaveLength(1);
    expect(s.decision().newest_own).toMatchObject({ counted: true, passed_over_weak: 1, within: false });
    expect(s.decision().anchor).toMatchObject({ distance_meters: 501 });

    // With weak fixes not ignored, the faint fix is the newest own fix as it is.
    const t = await setup({ ignoreWeakOwnFixes: false });
    await t.own(min(-30), 0);
    await t.own(min(-25), 0);
    await t.own(min(-20), 0);
    await t.own(min(-10), 500, -95);
    await t.stranger(F, 501);
    await t.run(F);
    expect(t.pings()).toHaveLength(0);
  });

  it('never closes an open condition', async () => {
    const s = await setup();
    await s.own(min(-40), 0);
    await s.stranger(min(-5), 800);
    await s.run(min(-5));
    expect(s.pings()).toHaveLength(1);
    // A stranger next to where the own fix was is not a close: only the
    // existing closes apply, and one fix back is short of closeFixes.
    await s.stranger(F, 1);
    await s.run(F);
    expect(s.pings()[0]!.closed_at).toBeNull();
  });
});

describe('newestCountedOwnFix and newestOwnTest', () => {
  const weak = weakFixSettings(null, parseRules({}).defaults);
  const ownFix = (id: string, minutes: number, meters: number, details: Record<string, unknown>): FixRow => ({
    id,
    tracker_id: 'tag',
    fix_at: min(minutes),
    latitude: north(meters),
    longitude: 0,
    accuracy_meters: 150,
    reported_by: OWN,
    source: 'poll',
    observed_at: min(minutes),
    details,
  });

  it('no own fix: none counts', () => {
    const n = newestCountedOwnFix([], weak);
    expect(newestOwnTest({ fix_at: F }, { latitude: 0, longitude: 0 }, 30, 15, n, 30)).toEqual({
      counted: false,
      reason: 'none',
      passed_over_weak: 0,
    });
  });

  it('every own fix read weak trailing: none counts, and the record says so', () => {
    // Moving with no signal reading: weak trailing with nothing before it.
    const moving = { speed: 5 };
    const n = newestCountedOwnFix([ownFix('b', -5, 500, moving), ownFix('a', -10, 400, moving)], weak);
    expect(n).toEqual({ fix: null, passedOverWeak: 2 });
    expect(newestOwnTest({ fix_at: F }, { latitude: north(500), longitude: 0 }, 30, 15, n, 30)).toMatchObject({
      counted: false,
      reason: 'weak-trailing',
    });
  });

  it('the own fix’s accuracy is not read', () => {
    const coarse = { ...ownFix('a', -5, 0, { advertised_rssi: -50 }), accuracy_meters: 5000 };
    const n = newestCountedOwnFix([coarse], weak);
    expect(newestOwnTest({ fix_at: F }, { latitude: north(40), longitude: 0 }, 30, 15, n, 30)).toMatchObject({
      counted: true,
      within: true,
    });
    expect(newestOwnTest({ fix_at: F }, { latitude: north(50), longitude: 0 }, 30, 15, n, 30)).toMatchObject({
      counted: true,
      within: false,
    });
  });
});
