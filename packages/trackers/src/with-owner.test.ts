import { describe, expect, it } from 'bun:test';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { TrackerPoller } from './poller.js';
import { parseRules } from './rules-file.js';
import { HOUR, at, north, silentLog } from './test-helpers.js';
import type { ProviderTracker, Rules, TrackerProvider, TrackerRuleEntry } from './types.js';
import { ownerPhones, phoneSpeedAt, withOwnerAllowance, withOwnerVerdict } from './with-owner.js';

const OWN = 'fake-own-phone';
const STRANGER = 'fake-stranger-phone';
const MINUTE = 60_000;
const SECOND = 1000;

/** The stranger fix's time in most cases: one hour in. */
const F = at(1);
const after = (base: Date, ms: number) => new Date(base.getTime() + ms);

async function setup(entry: Partial<TrackerRuleEntry> = {}, defaults: Record<string, unknown> = {}) {
  const store = new MemoryTrackerStore();
  const sent: NotifyInput[] = [];
  const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, silentLog);
  const phone = await store.upsertTracker(
    { provider: 'tile', providerTrackerId: 'phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true },
    at(0)
  );
  await store.learnOwnReporter('tile', OWN, phone.id, at(0));
  const tag = await store.upsertTracker(
    { provider: 'tile', providerTrackerId: 'tag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false },
    at(0)
  );
  const rules: Rules = parseRules({
    trackers: [{ match: { name: 'EXAMPLE bag' }, staleHours: 10_000, ...entry }],
    defaults: { remindHours: 24, ...defaults },
  });
  /** A fix of the tag `meters` north of 0,0; stored (observed) at its own time unless given. */
  const tagFix = (when: Date, meters: number, by: string | null, observedAt = when) =>
    store.insertFix(
      tag.id,
      { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 500, reportedBy: by, details: {} },
      observedAt
    );
  /** The owner's phone's own position `meters` north of 0,0, as the poll stores it. */
  const phoneFix = (when: Date, meters: number, observedAt = when, trackerId = phone.id) =>
    store.insertFix(
      trackerId,
      { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 300, reportedBy: OWN, details: {} },
      observedAt
    );
  const run = async (when: Date, r = rules) => engine.evaluate(await store.listTrackers(), r, when);
  const pings = () => store.conditions.filter((c) => c.rule === 'stranger-ping');
  const openPings = () => pings().filter((c) => c.closed_at === null);
  // The anchor: the owner's phone heard the tag at 0,0 at the start.
  await tagFix(at(0), 0, OWN);
  return { store, sent, engine, tag, phone, rules, tagFix, phoneFix, run, pings, openPings };
}

describe('stranger-ping with the owner: opening', () => {
  it('stays quiet when an owner phone was 20 m from the stranger fix 5 minutes before it', async () => {
    const { tagFix, phoneFix, run, pings, sent } = await setup();
    await phoneFix(after(F, -5 * MINUTE), 820);
    await tagFix(F, 800, STRANGER); // 800 m from the anchor
    await run(F);
    await run(after(F, 30 * MINUTE)); // and stays quiet: no hold involved
    expect(pings()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('opens when the owner phone was 2 km from the stranger fix', async () => {
    const { tagFix, phoneFix, run, pings, sent } = await setup();
    // 5 minutes after the fix, so the phone is not pending and there is no hold.
    await phoneFix(after(F, 5 * MINUTE), 2800);
    await tagFix(F, 800, STRANGER);
    await run(after(F, 5 * MINUTE));
    expect(pings()).toHaveLength(1);
    expect(sent[0]!.title).toBe('EXAMPLE bag: another phone reported it 800 m from its anchor');
  });

  it('opens at once, with no hold, when the phone position near it is 3 hours older than the fix', async () => {
    const { tagFix, phoneFix, run, pings } = await setup();
    await phoneFix(after(F, -3 * HOUR), 820);
    await tagFix(F, 800, STRANGER);
    await run(F);
    expect(pings()).toHaveLength(1);
  });

  it('allows for travel: a lagging phone position 660 m and 5.5 minutes away (about 2 m/s) stays quiet', async () => {
    const { tagFix, phoneFix, run, pings } = await setup();
    await phoneFix(after(F, -5.5 * MINUTE), 1340);
    await tagFix(F, 2000, STRANGER); // 660 m from the phone position
    await run(F);
    await run(after(F, 30 * MINUTE));
    expect(pings()).toHaveLength(0);
  });

  it('opens when the same 660 m is only 20 s apart: not plausible at 5 m/s', async () => {
    const { tagFix, phoneFix, run, pings } = await setup();
    await phoneFix(after(F, 20 * SECOND), 1340);
    await tagFix(F, 2000, STRANGER);
    await run(after(F, 20 * SECOND));
    expect(pings()).toHaveLength(1);
  });

  it('uses the phone position nearest in time to the fix, not only the newest', async () => {
    const { tagFix, phoneFix, run, pings } = await setup();
    await phoneFix(after(F, -1 * MINUTE), 810); // next to the fix
    await phoneFix(after(F, 12 * MINUTE), 9000); // newest, far away
    await tagFix(F, 800, STRANGER);
    await run(after(F, 12 * MINUTE));
    expect(pings()).toHaveLength(0);
  });

  it('a phone-kind tracker without is_reporter (someone else’s phone shared in) does not count', async () => {
    const { store, tagFix, phoneFix, run, pings } = await setup();
    const shared = await store.upsertTracker(
      { provider: 'tile', providerTrackerId: 'shared', name: 'EXAMPLE shared phone', kind: 'PHONE', isReporter: false },
      at(0)
    );
    await phoneFix(after(F, -2 * MINUTE), 805, after(F, -2 * MINUTE), shared.id);
    await tagFix(F, 800, STRANGER);
    await run(F);
    expect(pings()).toHaveLength(1);
  });

  it('a phone position’s time is its fix_at, not when the poll stored it', async () => {
    // Stored by the poll just before the fix, but the phone's own fix time is 3 hours old: no match.
    const stale = await setup();
    await stale.phoneFix(after(F, -3 * HOUR), 820, after(F, -1 * MINUTE));
    await stale.tagFix(F, 800, STRANGER);
    await stale.run(F);
    expect(stale.pings()).toHaveLength(1);

    // Its fix time is 2 minutes before, though the poll only stored it 3 hours later: a match.
    const late = await setup();
    await late.phoneFix(after(F, -2 * MINUTE), 820, after(F, 3 * HOUR));
    await late.tagFix(F, 800, STRANGER);
    await late.run(F);
    expect(late.pings()).toHaveLength(0);
  });

  it('withOwner: false restores the old behavior', async () => {
    for (const s of [await setup({ withOwner: false }), await setup({}, { withOwner: false })]) {
      await s.phoneFix(after(F, -5 * MINUTE), 820);
      await s.tagFix(F, 800, STRANGER);
      await s.run(F);
      expect(s.pings()).toHaveLength(1);
    }
  });
});

describe('stranger-ping with the owner: the hold', () => {
  /** Phone seen 4 minutes before the fix, 3 km from it, and nothing newer. */
  async function held(entry: Partial<TrackerRuleEntry> = {}) {
    const s = await setup(entry);
    await s.phoneFix(after(F, -4 * MINUTE), 3800);
    await s.tagFix(F, 800, STRANGER);
    return s;
  }

  it('holds while the phone may still report, then opens once withOwnerHoldMinutes have passed', async () => {
    const { run, pings, sent } = await held();
    await run(F);
    await run(after(F, 4 * MINUTE));
    expect(pings()).toHaveLength(0);
    await run(after(F, 5 * MINUTE)); // default withOwnerHoldMinutes: 5, from when the fix was stored
    expect(pings()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.priority).toBe('interrupt');
  });

  it('the hold is counted from the fix’s observed_at, so a fresh engine (a restart) keeps it', async () => {
    const { store, rules, run, pings } = await held();
    await run(F);
    const restarted = new ConditionEngine(store, { send: async () => {} }, silentLog);
    await restarted.evaluate(await store.listTrackers(), rules, after(F, 3 * MINUTE));
    expect(pings()).toHaveLength(0);
    await restarted.evaluate(await store.listTrackers(), rules, after(F, 6 * MINUTE));
    expect(pings()).toHaveLength(1);
  });

  it('ends early: a phone position after the fix and near it keeps it quiet', async () => {
    const { phoneFix, run, pings } = await held();
    await run(F);
    await phoneFix(after(F, 2 * MINUTE), 820);
    await run(after(F, 2 * MINUTE));
    await run(after(F, 30 * MINUTE));
    expect(pings()).toHaveLength(0);
  });

  it('ends early: a phone position after the fix and far from it opens at once', async () => {
    const { phoneFix, run, pings } = await held();
    await run(F);
    await phoneFix(after(F, 2 * MINUTE), 4000);
    await run(after(F, 2 * MINUTE));
    expect(pings()).toHaveLength(1);
  });

  it('withOwnerHoldMinutes: 0 opens at once', async () => {
    const { run, pings } = await held({ withOwnerHoldMinutes: 0 });
    await run(F);
    expect(pings()).toHaveLength(1);
  });

  it('withOwner: false opens at once', async () => {
    const { run, pings } = await held({ withOwner: false });
    await run(F);
    expect(pings()).toHaveLength(1);
  });
});

describe('stranger-ping with the owner: an open condition', () => {
  /** An announced stranger-ping, opened by a fix at 800 m with no phone around. */
  async function opened(entry: Partial<TrackerRuleEntry> = {}) {
    const s = await setup(entry);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.openPings()).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    return s;
  }

  it('closes on the next evaluation when the newest stranger fix is next to an owner phone, with one notice', async () => {
    const { tagFix, phoneFix, run, openPings, sent } = await opened();
    const F2 = at(2);
    await phoneFix(after(F2, -3 * MINUTE), 830);
    await tagFix(F2, 810, STRANGER); // still 810 m from the anchor
    await run(F2);
    expect(openPings()).toHaveLength(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ priority: 'notice', title: 'EXAMPLE bag: reported next to one of your own phones' });
    expect(sent[1]!.body).toContain('One of your own phones was 20 m from this fix, at a position 3m before it.');
    await run(at(3)); // nothing more
    expect(sent).toHaveLength(2);
  });

  it('closes one already open when a phone position arrives next to the newest fix, with no new tag fix', async () => {
    const { phoneFix, run, openPings, sent } = await opened();
    await phoneFix(after(F, 1 * MINUTE), 790);
    await run(after(F, 1 * MINUTE));
    expect(openPings()).toHaveLength(0);
    expect(sent.at(-1)!.body).toContain('at a position 1m after it.');
  });

  it('closes silently when the open had not been announced', async () => {
    const s = await setup();
    const unannounced = new ConditionEngine(s.store, null, silentLog);
    await s.tagFix(F, 800, STRANGER);
    await unannounced.evaluate(await s.store.listTrackers(), s.rules, F);
    expect(s.openPings()).toHaveLength(1);
    await s.phoneFix(after(F, 1 * MINUTE), 790);
    await s.run(after(F, 1 * MINUTE));
    expect(s.openPings()).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  it('does not re-announce movement while with the owner: it closes instead', async () => {
    const { tagFix, phoneFix, run, sent, openPings } = await opened();
    const F2 = at(2);
    await phoneFix(after(F2, -2 * MINUTE), 1500);
    await tagFix(F2, 1520, STRANGER); // 720 m from the fix last announced
    await run(F2);
    expect(sent.some((s) => s.title.includes('moved'))).toBe(false);
    expect(openPings()).toHaveLength(0);
  });

  it('holds a re-announce while a phone may still report, then re-announces', async () => {
    const { tagFix, phoneFix, run, sent, openPings } = await opened();
    const F2 = at(2);
    await phoneFix(after(F2, -4 * MINUTE), 5000);
    await tagFix(F2, 1520, STRANGER);
    await run(F2);
    expect(sent).toHaveLength(1);
    await run(after(F2, 5 * MINUTE));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ priority: 'notice', title: 'EXAMPLE bag: reported again, moved, 1520 m from its anchor' });
    expect(openPings()).toHaveLength(1);
  });

  it('withOwner: false leaves it open and re-announces movement as before', async () => {
    const { tagFix, phoneFix, run, sent, openPings } = await opened({ withOwner: false });
    const F2 = at(2);
    await phoneFix(after(F2, -2 * MINUTE), 1500);
    await tagFix(F2, 1520, STRANGER);
    await run(F2);
    expect(openPings()).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.title).toBe('EXAMPLE bag: reported again, moved, 1520 m from its anchor');
  });

  it('an own fix still closes it with the own-fix message', async () => {
    const { tagFix, run, sent, openPings } = await opened();
    await tagFix(at(2), 800, OWN);
    await run(at(2));
    expect(openPings()).toHaveLength(0);
    expect(sent.at(-1)!.title).toBe('EXAMPLE bag: your own phone reported it');
  });
});

describe('stranger-ping with the owner: the phone’s speed', () => {
  /** The owner's phone's own position, with the speed the phone reported when given. */
  async function speedFix(s: Awaited<ReturnType<typeof setup>>, when: Date, meters: number, speed?: number) {
    return s.store.insertFix(
      s.phone.id,
      {
        at: when,
        latitude: north(meters),
        longitude: 0,
        accuracyMeters: 10,
        reportedBy: OWN,
        details: speed === undefined ? {} : { speed },
      },
      when
    );
  }

  it('driving: a report 900 m from a phone position 30 s off, the phone doing 30 m/s, stays quiet', async () => {
    const s = await setup();
    // 75 + max(5, 1.5 * 30) * 30 = 1425 m allowed
    await speedFix(s, after(F, -30 * SECOND), 1700, 30);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 30 * MINUTE));
    expect(s.pings()).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  it('driving: with no reported speed, the speed comes from the phone’s neighboring position', async () => {
    const s = await setup();
    await speedFix(s, after(F, -90 * SECOND), -100); // 1800 m in the 60 s before: 30 m/s
    await speedFix(s, after(F, -30 * SECOND), 1700);
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    await s.run(after(F, 30 * MINUTE));
    expect(s.pings()).toHaveLength(0);
  });

  it('a phone at rest: the same far report still opens, exactly as before', async () => {
    for (const reported of [0, undefined]) {
      const s = await setup();
      // At rest: reported 0, or a neighbor at the same spot 2 minutes earlier.
      if (reported === undefined) await speedFix(s, after(F, -150 * SECOND), 1700);
      await speedFix(s, after(F, -30 * SECOND), 1700, reported);
      await s.tagFix(F, 800, STRANGER);
      await s.run(after(F, 5 * MINUTE)); // past the hold: the phone has nothing after F
      expect(s.pings()).toHaveLength(1); // 75 + 5 * 30 = 225 m allowed; 900 m off
      expect(s.sent[0]!.priority).toBe('interrupt');
    }
  });

  it('a neighbor more than 10 minutes off says nothing: the test is the flat one', async () => {
    const s = await setup();
    await speedFix(s, after(F, -11 * MINUTE - 30 * SECOND), -18_000);
    await speedFix(s, after(F, -30 * SECOND), 1700);
    await s.tagFix(F, 800, STRANGER);
    await s.run(after(F, 5 * MINUTE));
    expect(s.pings()).toHaveLength(1);
  });

  it('withOwnerSpeedFactor: 0 or withOwnerSpeedSeconds: 0 leaves the flat test', async () => {
    for (const entry of [{ withOwnerSpeedFactor: 0 }, { withOwnerSpeedSeconds: 0 }]) {
      const s = await setup(entry);
      await speedFix(s, after(F, -30 * SECOND), 1700, 30);
      await s.tagFix(F, 800, STRANGER);
      await s.run(after(F, 5 * MINUTE));
      expect(s.pings()).toHaveLength(1);
    }
  });

  it('a driving phone closes an open stranger-ping on the next report beside it', async () => {
    const s = await setup();
    await s.tagFix(F, 800, STRANGER);
    await s.run(F);
    expect(s.openPings()).toHaveLength(1);
    const F2 = at(2);
    await speedFix(s, after(F2, 20 * SECOND), 2400, 28);
    await s.tagFix(F2, 1800, STRANGER); // 600 m from the phone; 75 + 42 * 20 = 915 m allowed
    await s.run(after(F2, 20 * SECOND));
    expect(s.openPings()).toHaveLength(0);
    expect(s.sent.at(-1)!.title).toBe('EXAMPLE bag: reported next to one of your own phones');
  });
});

describe('withOwnerAllowance and phoneSpeedAt', () => {
  const settings = {
    withOwnerMeters: 75,
    withOwnerSpeed: 5,
    withOwnerSpeedFactor: 1.5,
    withOwnerSpeedCap: 45,
    withOwnerSpeedSeconds: 120,
  };
  const pos = (id: string, when: Date, meters: number, speed?: number | null) => ({
    tracker_id: id,
    fix_at: when,
    latitude: north(meters),
    longitude: 0,
    ...(speed !== undefined ? { speed } : {}),
  });

  it('a phone at rest gives exactly the flat allowance', () => {
    for (const dt of [0, 10, 120, 600]) {
      expect(withOwnerAllowance(settings, dt, 0)).toEqual({ meters: 75 + 5 * dt, rateMetersPerSecond: 5 });
    }
  });

  it('a slow phone never lowers the rate below withOwnerSpeed', () => {
    expect(withOwnerAllowance(settings, 60, 2).rateMetersPerSecond).toBe(5);
  });

  it('scales with the phone’s speed for the first withOwnerSpeedSeconds, then accrues at withOwnerSpeed', () => {
    expect(withOwnerAllowance(settings, 30, 30)).toEqual({ meters: 75 + 45 * 30, rateMetersPerSecond: 45 });
    expect(withOwnerAllowance(settings, 120, 30).meters).toBeCloseTo(75 + 45 * 120, 9);
    // 200 s: 120 s at 45 m/s and the other 80 s at 5 m/s.
    expect(withOwnerAllowance(settings, 200, 30).meters).toBeCloseTo(75 + 45 * 120 + 5 * 80, 9);
  });

  it('caps the phone’s speed at withOwnerSpeedCap', () => {
    expect(withOwnerAllowance(settings, 10, 100)).toEqual({ meters: 75 + 67.5 * 10, rateMetersPerSecond: 67.5 });
    expect(withOwnerAllowance(settings, 10, 45)).toEqual(withOwnerAllowance(settings, 10, 100));
  });

  it('phoneSpeedAt: the reported speed first, else the nearest neighbor of the same phone within 10 minutes, else 0', () => {
    const p = pos('p', F, 0);
    expect(phoneSpeedAt(pos('p', F, 0, 12), [pos('p', after(F, 60 * SECOND), 6000)])).toBe(12);
    // A reported 0 is a speed: the phone said it was still.
    expect(phoneSpeedAt(pos('p', F, 0, 0), [pos('p', after(F, 60 * SECOND), 6000)])).toBe(0);
    // Unknown (null) falls back to the neighbor: the nearer one, before or after.
    const near = phoneSpeedAt(pos('p', F, 0, null), [
      pos('p', after(F, -5 * MINUTE), -9000),
      pos('p', after(F, 60 * SECOND), 1200),
    ]);
    expect(near).toBeCloseTo(20, 1);
    // Another phone's position is never a neighbor.
    expect(phoneSpeedAt(p, [pos('q', after(F, 60 * SECOND), 1200)])).toBe(0);
    // Beyond 10 minutes, or none at all.
    expect(phoneSpeedAt(p, [pos('p', after(F, 11 * MINUTE), 9000)])).toBe(0);
    expect(phoneSpeedAt(p, [p])).toBe(0);
  });

  it('withOwnerVerdict carries the rate it used', () => {
    const fix = { fix_at: F, latitude: north(800), longitude: 0, observed_at: F };
    const v = withOwnerVerdict(
      fix,
      [{ id: 'p', last_fix_at: after(F, 20 * SECOND) }],
      [pos('p', after(F, 20 * SECOND), 1400, 30)],
      { ...settings, withOwner: true, withOwnerMinutes: 15, withOwnerHoldMinutes: 5 },
      F
    );
    expect(v).toMatchObject({ kind: 'with', rateMetersPerSecond: 45, dtSeconds: 20 });
  });
});

describe('withOwnerVerdict and ownerPhones', () => {
  const settings = {
    withOwner: true,
    withOwnerMeters: 75,
    withOwnerMinutes: 15,
    withOwnerSpeed: 5,
    withOwnerSpeedFactor: 1.5,
    withOwnerSpeedCap: 45,
    withOwnerSpeedSeconds: 120,
    withOwnerHoldMinutes: 5,
  };
  const fix = { fix_at: F, latitude: north(800), longitude: 0, observed_at: F };
  const phoneRow = (id: string, when: Date, meters: number) => ({
    id: `fix-${id}-${when.getTime()}`,
    tracker_id: id,
    fix_at: when,
    latitude: north(meters),
    longitude: 0,
    accuracy_meters: 300,
    reported_by: OWN,
    source: 'poll' as const,
    observed_at: when,
    details: {},
  });

  it('is with the owner when any phone passes, whatever the others say', () => {
    const v = withOwnerVerdict(
      fix,
      [
        { id: 'p1', last_fix_at: after(F, -2 * MINUTE) },
        { id: 'p2', last_fix_at: after(F, 1 * MINUTE) },
      ],
      [phoneRow('p1', after(F, -2 * MINUTE), 9000), phoneRow('p2', after(F, 1 * MINUTE), 850)],
      settings,
      F
    );
    expect(v.kind).toBe('with');
  });

  it('just inside withOwnerMeters plus travel is with; just beyond is not', () => {
    const phones = [{ id: 'p', last_fix_at: after(F, 10 * SECOND) }];
    // 75 + 5 * 10 = 125 m
    const at124 = withOwnerVerdict(fix, phones, [phoneRow('p', after(F, 10 * SECOND), 924)], settings, F);
    const at126 = withOwnerVerdict(fix, phones, [phoneRow('p', after(F, 10 * SECOND), 926)], settings, F);
    expect(at124.kind).toBe('with');
    expect(at126.kind).toBe('no');
  });

  it('ownerPhones: reporting devices of the same provider, never the tracker itself', () => {
    const base = { kind: 'PHONE', last_fix_at: null } as const;
    const rows = [
      { ...base, id: 'a', provider: 'tile', is_reporter: true },
      { ...base, id: 'b', provider: 'tile', is_reporter: false },
      { ...base, id: 'c', provider: 'other', is_reporter: true },
    ] as unknown as Parameters<typeof ownerPhones>[1];
    expect(ownerPhones(rows[0]!, rows).map((t) => t.id)).toEqual([]);
    expect(ownerPhones({ ...rows[1]! }, rows).map((t) => t.id)).toEqual(['a']);
  });
});

describe('the poll stores an unwatched owner phone’s own position', () => {
  it('stores a fix for each new phone fix time, with the vendor’s time as fix_at, and it keeps a stranger-ping quiet', async () => {
    const store = new MemoryTrackerStore();
    const sent: NotifyInput[] = [];
    const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, silentLog);
    const listed: ProviderTracker[] = [];
    const provider: TrackerProvider = { id: 'tile', listTrackers: async () => listed };
    // Only the bag is watched; the phone is not in the rules.
    const rules = parseRules({ trackers: [{ match: { name: 'EXAMPLE bag' }, staleHours: 10_000 }] });
    const poller = new TrackerPoller([provider], store, engine, { current: async () => rules }, async () => {}, silentLog);
    const phoneAt = (when: Date, meters: number): ProviderTracker => ({
      providerTrackerId: 'phone',
      name: 'EXAMPLE phone',
      kind: 'PHONE',
      isReporter: true,
      lastFix: { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 300, reportedBy: OWN, details: {} },
    });
    const bagAt = (when: Date, meters: number, by: string): ProviderTracker => ({
      providerTrackerId: 'bag',
      name: 'EXAMPLE bag',
      kind: 'TILE',
      isReporter: false,
      lastFix: { at: when, latitude: north(meters), longitude: 0, accuracyMeters: 500, reportedBy: by, details: {} },
    });

    listed.splice(0, listed.length, phoneAt(at(0), 0), bagAt(at(0), 0, OWN));
    await poller.pollOnce(at(0));
    // The phone's own state is 2 minutes older than the poll that sees it.
    listed.splice(0, listed.length, phoneAt(after(F, -2 * MINUTE), 820), bagAt(F, 800, STRANGER));
    await poller.pollOnce(after(F, 3 * MINUTE));

    const phone = store.trackers.find((t) => t.provider_tracker_id === 'phone')!;
    const phoneFixes = store.fixes.filter((f) => f.tracker_id === phone.id);
    expect(phoneFixes.map((f) => f.fix_at)).toEqual([at(0), after(F, -2 * MINUTE)]);
    expect(phoneFixes[1]!.observed_at).toEqual(after(F, 3 * MINUTE));
    expect(store.conditions.filter((c) => c.rule === 'stranger-ping')).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});
