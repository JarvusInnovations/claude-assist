import { describe, expect, it } from 'bun:test';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { parseRules } from './rules-file.js';
import { at, north, silentLog } from './test-helpers.js';
import type { Rules, TrackerRuleEntry } from './types.js';

const OWN = 'fake-own-phone';
const STRANGER = 'fake-stranger-phone';

async function setup(entry: Partial<TrackerRuleEntry> = {}, defaults: Record<string, number> = {}) {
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
  /** A fix `meters` north of 0,0, by the owner's phone, a stranger's, or nobody named. */
  const fix = (hours: number, meters: number, by: string | null) =>
    store.insertFix(
      tag.id,
      { at: at(hours), latitude: north(meters), longitude: 0, accuracyMeters: 500, reportedBy: by, details: {} },
      at(hours)
    );
  /** A fix brought in from vendor history: no reporter, `source: history`. */
  const historyFix = (hours: number, meters: number) =>
    store.recordHistory(
      tag.id,
      [{ at: at(hours), latitude: north(meters), longitude: 0, accuracyMeters: 30, reportedBy: null, details: {} }],
      at(hours),
      at(hours)
    );
  const run = async (hours: number, r = rules) => engine.evaluate(await store.listTrackers(), r, at(hours));
  const pings = () => store.conditions.filter((c) => c.rule === 'stranger-ping');
  return { store, sent, fix, historyFix, run, pings, tag };
}

describe('stranger-ping', () => {
  it('opens on an other fix beyond jitterMeters from the newest own fix, not within it', async () => {
    const { sent, fix, run, pings } = await setup();
    await fix(0, 0, OWN);
    await run(0);
    await fix(1, 60, STRANGER); // within 75 m of the own fix: nothing
    await run(1);
    expect(pings()).toHaveLength(0);

    await fix(2, 90, STRANGER); // 90 m: beyond, even though accuracy is ±500 m
    await run(2);
    expect(pings()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.priority).toBe('interrupt');
    expect(sent[0]!.title).toBe('EXAMPLE bag: another phone reported it 90 m from its anchor');
    expect(sent[0]!.body).toContain('Rule: stranger-ping.');
    expect(sent[0]!.body).toContain('90 m from its anchor, the last own fix, 2h old.');
  });

  it('the anchor is the newest own fix, not an older one', async () => {
    const { fix, run, pings } = await setup();
    await fix(0, 0, OWN);
    await fix(1, 1000, OWN); // the owner carried it 1 km
    await fix(2, 1040, STRANGER); // 40 m from the newest own fix
    await run(2);
    expect(pings()).toHaveLength(0);
  });

  it('with no own fix on record, the anchor is the oldest stored fix', async () => {
    const { sent, fix, run, pings } = await setup();
    await fix(0, 0, STRANGER);
    await run(0);
    await fix(1, 50, STRANGER);
    await run(1);
    expect(pings()).toHaveLength(0);
    await fix(2, 200, STRANGER);
    await run(2);
    expect(pings()).toHaveLength(1);
    expect(sent[0]!.body).toContain('the oldest stored fix (no own fix on record)');
  });

  it('closes on an own fix, with one notice', async () => {
    const { sent, fix, run, store, pings } = await setup();
    await fix(0, 0, OWN);
    await fix(1, 500, STRANGER);
    await run(1);
    await fix(2, 0, null); // no reporter: neither opens, closes nor moves anything
    await run(2);
    expect(pings()[0]!.closed_at).toBeNull();
    await fix(3, 500, OWN);
    await run(3);
    expect(pings()[0]!.closed_at).toEqual(at(3));
    expect(sent.at(-1)).toMatchObject({ priority: 'notice', title: 'EXAMPLE bag: your own phone reported it' });
    expect(store.conditions.filter((c) => !c.closed_at)).toHaveLength(0);
  });

  it('re-announces at interrupt only when a later other fix is beyond jitterMeters from the one last announced', async () => {
    const { sent, fix, run } = await setup();
    await fix(0, 0, OWN);
    await fix(1, 500, STRANGER);
    await run(1);
    expect(sent).toHaveLength(1);

    await fix(2, 560, STRANGER); // 60 m from the announced fix: no
    await run(2);
    expect(sent).toHaveLength(1);

    await fix(3, 590, STRANGER); // 90 m from the announced fix (at 500): yes
    await run(3);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ priority: 'interrupt', title: 'EXAMPLE bag: reported again, moved, 590 m from its anchor' });

    await fix(4, 640, STRANGER); // 50 m from the fix now last announced (590): no
    await run(4);
    expect(sent).toHaveLength(2);

    // A reminder in between is a notice, never another interrupt.
    await run(27);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.priority).toBe('notice');
    expect(sent.filter((s) => s.priority === 'interrupt')).toHaveLength(2);
  });

  it('jitterMeters is set per tracker or in defaults', async () => {
    const perTracker = await setup({ jitterMeters: 200 });
    await perTracker.fix(0, 0, OWN);
    await perTracker.fix(1, 150, STRANGER);
    await perTracker.run(1);
    expect(perTracker.pings()).toHaveLength(0);

    const viaDefaults = await setup({}, { jitterMeters: 20 });
    await viaDefaults.fix(0, 0, OWN);
    await viaDefaults.fix(1, 30, STRANGER);
    await viaDefaults.run(1);
    expect(viaDefaults.pings()).toHaveLength(1);
  });

  it('is silent with strangerPing: false', async () => {
    const { sent, fix, run, pings } = await setup({ strangerPing: false });
    await fix(0, 0, OWN);
    await fix(1, 5000, STRANGER);
    await run(1);
    await fix(2, 9000, STRANGER);
    await run(2);
    expect(pings()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('an unwatched tracker raises nothing', async () => {
    const { sent, fix, run, pings } = await setup({ match: { name: 'EXAMPLE other' } });
    await fix(0, 0, OWN);
    await fix(1, 5000, STRANGER);
    await run(1);
    expect(pings()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe('stranger-ping and history fixes', () => {
  it('a newest fix from history, far from the anchor, opens nothing', async () => {
    const { sent, fix, historyFix, run, pings } = await setup();
    await fix(0, 0, OWN);
    await run(0);
    await historyFix(1, 5000);
    await run(1);
    expect(pings()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('a newest fix from history at the anchor neither closes nor re-announces an open one', async () => {
    const { sent, fix, historyFix, run, pings } = await setup();
    await fix(0, 0, OWN);
    await fix(1, 500, STRANGER);
    await run(1);
    expect(pings()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    await historyFix(2, 0); // where the owner left it, but no one is known to have reported it
    await run(2);
    await historyFix(3, 3000); // far away, and still no reporter
    await run(3);
    expect(pings()[0]!.closed_at).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('is never the anchor: an older history fix does not stand in for the oldest polled fix', async () => {
    const { sent, fix, historyFix, run, pings } = await setup();
    await fix(10, 0, STRANGER); // the oldest polled fix, no own fix on record
    await run(10);
    await historyFix(1, 5000); // backfilled, older than anything polled, 5 km off
    await fix(11, 50, STRANGER); // 50 m from the polled anchor, 4.95 km from the history fix
    await run(11);
    expect(pings()).toHaveLength(0);
    await fix(12, 200, STRANGER);
    await run(12);
    expect(pings()).toHaveLength(1);
    expect(sent[0]!.body).toContain('200 m from its anchor');
  });

  it("the poll's report of a fix history stored first gives it the reporter, and then it counts", async () => {
    const { store, fix, historyFix, run, pings, tag } = await setup();
    await fix(0, 0, OWN);
    await run(0);
    await historyFix(1, 500);
    await run(1);
    expect(pings()).toHaveLength(0);
    const before = store.fixes.find((f) => f.fix_at.getTime() === at(1).getTime())!;
    expect(before.source).toBe('history');

    await fix(1, 500, STRANGER); // the poll sees the same fix, with its reporter
    const after = store.fixes.filter((f) => f.tracker_id === tag.id && f.fix_at.getTime() === at(1).getTime());
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, source: 'poll', reported_by: STRANGER });
    expect((await store.getTracker(tag.id))!.last_reported_by).toBe(STRANGER);
    await run(2);
    expect(pings()).toHaveLength(1);
  });
});

describe('missing', () => {
  it('announces each new fix once at interrupt, whoever reported it and wherever it is', async () => {
    const { sent, fix, run, store } = await setup({ missing: true });
    await fix(0, 0, STRANGER);
    await run(0); // the flag is first seen: the newest fix is the baseline, nothing sent
    expect(sent).toHaveLength(0);

    await fix(1, 10, OWN);
    await run(1);
    await run(1.5); // the same fix again: nothing
    await fix(2, 5000, STRANGER);
    await run(2);
    await fix(3, 5000, null);
    await run(3);
    await run(200); // no reminders, ever
    expect(sent.map((s) => s.priority)).toEqual(['interrupt', 'interrupt', 'interrupt']);
    expect(sent[0]!.title).toBe('EXAMPLE bag: new fix (marked missing)');
    expect(sent[0]!.body).toContain('Rule: missing.');
    expect(store.conditions.filter((c) => c.rule !== 'missing')).toHaveLength(0);
  });

  it('a failed delivery is retried next poll, and still sent once', async () => {
    const store = new MemoryTrackerStore();
    const sent: NotifyInput[] = [];
    let fail = true;
    const engine = new ConditionEngine(
      store,
      {
        send: async (i) => {
          if (fail) {
            fail = false;
            throw new Error('delivery failed');
          }
          sent.push(i);
        },
      },
      silentLog
    );
    const t = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'x', name: 'EXAMPLE scooter', kind: 'TILE', isReporter: false }, at(0));
    const rules = parseRules({ trackers: [{ match: { name: 'EXAMPLE scooter' }, missing: true }] });
    await engine.evaluate(await store.listTrackers(), rules, at(0));
    await store.insertFix(t.id, { at: at(1), latitude: 0, longitude: 0, accuracyMeters: 10, reportedBy: null, details: {} }, at(1));
    await engine.evaluate(await store.listTrackers(), rules, at(1));
    await engine.evaluate(await store.listTrackers(), rules, at(2));
    await engine.evaluate(await store.listTrackers(), rules, at(3));
    expect(sent).toHaveLength(1);
  });

  it('raises no stale; an open stale closes without a notice when the flag is seen', async () => {
    const { sent, fix, run, store } = await setup({ staleHours: 1 });
    await fix(0, 0, OWN);
    await run(5);
    const stale = store.conditions.find((c) => c.rule === 'stale')!;
    expect(stale.closed_at).toBeNull();
    expect(sent).toHaveLength(1);

    const missingRules = parseRules({ trackers: [{ match: { name: 'EXAMPLE bag' }, staleHours: 1, missing: true }] });
    await run(6, missingRules);
    expect(store.conditions.find((c) => c.rule === 'stale')!.closed_at).toEqual(at(6));
    expect(sent).toHaveLength(1);
    await run(500, missingRules);
    expect(store.conditions.filter((c) => c.rule === 'stale')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('evaluates neither left-zone nor stranger-ping for it', async () => {
    const store = new MemoryTrackerStore();
    const sent: NotifyInput[] = [];
    const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, silentLog);
    const phone = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'p', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true }, at(0));
    await store.learnOwnReporter('tile', OWN, phone.id, at(0));
    const t = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'x', name: 'EXAMPLE scooter', kind: 'TILE', isReporter: false }, at(0));
    const rules = parseRules({
      zones: { home: { latitude: 0, longitude: 0, radiusMeters: 100 } },
      trackers: [{ match: { name: 'EXAMPLE scooter' }, zone: 'home', missing: true }],
    });
    await store.insertFix(t.id, { at: at(0), latitude: 0, longitude: 0, accuracyMeters: 10, reportedBy: OWN, details: {} }, at(0));
    await engine.evaluate(await store.listTrackers(), rules, at(0));
    await store.insertFix(t.id, { at: at(1), latitude: north(5000), longitude: 0, accuracyMeters: 10, reportedBy: STRANGER, details: {} }, at(1));
    await engine.evaluate(await store.listTrackers(), rules, at(1));
    expect(store.conditions.map((c) => c.rule)).toEqual(['missing']);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toBe('EXAMPLE scooter: new fix (marked missing)');
  });

  it('dropping the flag closes it silently', async () => {
    const { sent, fix, run, store } = await setup({ missing: true });
    await fix(0, 0, OWN);
    await run(0);
    await run(1, parseRules({ trackers: [{ match: { name: 'EXAMPLE bag' }, staleHours: 10_000 }] }));
    expect(store.conditions.find((c) => c.rule === 'missing')!.closed_at).toEqual(at(1));
    expect(sent).toHaveLength(0);
  });
});
