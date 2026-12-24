import { describe, expect, it } from 'bun:test';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import {
  ANCHOR_FETCH_CAP,
  ConditionEngine,
  anchorFetchCount,
  componentMedian,
  isBackAtAnchor,
  pickAnchorFixes,
} from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { TrackerPoller } from './poller.js';
import { parseRules } from './rules-file.js';
import { haversineMeters } from './rules.js';
import { at, north, silentLog } from './test-helpers.js';
import type { FixRow, ProviderTracker, Rules, TrackerRuleEntry } from './types.js';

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
  return { store, sent, fix, historyFix, run, pings, tag, rules, engine };
}

describe('stranger-ping', () => {
  it('opens on an other fix with no signal reading beyond the ceiling plus the anchor radius, not within it', async () => {
    const { sent, fix, run, pings } = await setup();
    await fix(0, 0, OWN);
    await run(0);
    // One own fix: the anchor is good to ±30 m, so the test is 75 + 30 = 105 m.
    await fix(1, 100, STRANGER); // within 105 m of the own fix: nothing
    await run(1);
    expect(pings()).toHaveLength(0);

    await fix(2, 110, STRANGER); // 110 m: beyond, even though accuracy is ±500 m
    await run(2);
    expect(pings()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.priority).toBe('interrupt');
    expect(sent[0]!.title).toBe('EXAMPLE bag: another phone reported it 110 m from its anchor');
    expect(sent[0]!.body).toContain('Rule: stranger-ping.');
    expect(sent[0]!.body).toContain('110 m from its anchor, the last own fix, 2h old.');
    expect(sent[0]!.body).toContain('is 75 m; anchor ±30 m.');
  });

  it('the anchor follows the newest own fixes, not an older one', async () => {
    const { fix, run, pings } = await setup();
    await fix(0, 0, OWN);
    await fix(1, 1000, OWN); // the owner carried it 1 km
    await fix(1.5, 1000, OWN); // and its phone reported it there again
    await fix(2, 1040, STRANGER); // 40 m from the median of the own fixes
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

  it('re-announces, at notice, only when a later other fix is beyond ceilingMeters from the one last announced', async () => {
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
    expect(sent[1]).toMatchObject({ priority: 'notice', title: 'EXAMPLE bag: reported again, moved, 590 m from its anchor' });

    await fix(4, 640, STRANGER); // 50 m from the fix now last announced (590): no
    await run(4);
    expect(sent).toHaveLength(2);

    // A reminder in between is a notice, never another interrupt: only the open was one.
    await run(27);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.priority).toBe('notice');
    expect(sent.filter((s) => s.priority === 'interrupt')).toHaveLength(1);
  });

  it('ceilingMeters is set per tracker or in defaults', async () => {
    const perTracker = await setup({ ceilingMeters: 200 });
    await perTracker.fix(0, 0, OWN);
    await perTracker.fix(1, 150, STRANGER);
    await perTracker.run(1);
    expect(perTracker.pings()).toHaveLength(0);

    const viaDefaults = await setup({}, { ceilingMeters: 20 });
    await viaDefaults.fix(0, 0, OWN);
    await viaDefaults.fix(1, 60, STRANGER); // beyond 20 + the ±30 m anchor
    await viaDefaults.run(1);
    expect(viaDefaults.pings()).toHaveLength(1);
  });

  it('jitterMeters, the old name, still sets the ceiling per tracker or in defaults', async () => {
    const perTracker = await setup({ jitterMeters: 200 });
    await perTracker.fix(0, 0, OWN);
    await perTracker.fix(1, 150, STRANGER);
    await perTracker.run(1);
    expect(perTracker.pings()).toHaveLength(0);

    const viaDefaults = await setup({}, { jitterMeters: 20 });
    await viaDefaults.fix(0, 0, OWN);
    await viaDefaults.fix(1, 60, STRANGER); // beyond 20 + the ±30 m anchor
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

describe('stranger-ping anchor: the median of recent own fixes', () => {
  /** Five own fixes at 0 m, then one stray own fix 100 m north as the newest. */
  async function strayed(entry: Partial<TrackerRuleEntry> = {}, defaults: Record<string, number> = {}) {
    const s = await setup(entry, defaults);
    for (let h = 0; h < 5; h++) await s.fix(h, 0, OWN);
    await s.fix(5, 100, OWN); // the owner's phone reported it from its own stale spot
    await s.run(5);
    await s.fix(6, -30, STRANGER); // 30 m from where the tracker sits, 130 m from the stray
    await s.run(6);
    return s;
  }

  it('one stray own fix does not move the anchor: a stranger 30 m from the cluster opens nothing', async () => {
    const { sent, pings } = await strayed();
    expect(pings()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('anchorFixes: 1 is the old rule: the stray is the anchor and the stranger opens it', async () => {
    const perTracker = await strayed({ anchorFixes: 1 });
    expect(perTracker.pings()).toHaveLength(1);
    expect(perTracker.sent[0]!.title).toBe('EXAMPLE bag: another phone reported it 130 m from its anchor');
    expect(perTracker.sent[0]!.body).toContain('130 m from its anchor, the last own fix, 1h old.');

    const viaDefaults = await strayed({}, { anchorFixes: 1 });
    expect(viaDefaults.pings()).toHaveLength(1);
  });

  it('a real move: the newest five own fixes far away carry the anchor with them', async () => {
    const { sent, fix, run, pings } = await setup();
    for (let h = 0; h < 5; h++) await fix(h, 0, OWN);
    for (let h = 5; h < 10; h++) await fix(h, 5000, OWN); // the owner took it 5 km away
    await run(9);
    await fix(10, 5300, STRANGER); // 300 m from where it now sits
    await run(10);
    expect(pings()).toHaveLength(1);
    expect(sent[0]!.title).toBe('EXAMPLE bag: another phone reported it 300 m from its anchor');
    // The anchor's age is the newest own fix's.
    expect(sent[0]!.body).toContain('300 m from its anchor, the median of the last 5 own fixes, 1h old.');
  });

  it('with fewer own fixes than anchorFixes it uses the ones there are', async () => {
    // One own fix: that fix.
    const one = await setup();
    await one.fix(0, 0, OWN);
    await one.fix(1, 120, STRANGER);
    await one.run(1);
    expect(one.sent[0]!.body).toContain('120 m from its anchor, the last own fix, 1h old.');

    // Two: the mean of the two (an even count averages the middle pair).
    const two = await setup();
    await two.fix(0, 0, OWN);
    await two.fix(1, 200, OWN);
    await two.fix(2, 150, STRANGER); // 50 m from the anchor at 100 m: nothing
    await two.run(2);
    expect(two.pings()).toHaveLength(0);
    await two.fix(3, 300, STRANGER);
    await two.run(3);
    expect(two.sent[0]!.body).toContain('200 m from its anchor, the median of the last 2 own fixes, 2h old.');
    // The two own fixes disagree by 200 m: the anchor is only good to ±100 m.
    expect(two.sent[0]!.body).toContain('anchor ±100 m.');

    // Four, out of order in time: sorted 0, 100, 300, 1000, so the anchor is at 200 m.
    const four = await setup();
    await four.fix(0, 300, OWN);
    await four.fix(1, 1000, OWN);
    await four.fix(2, 0, OWN);
    await four.fix(3, 100, OWN);
    await four.fix(4, 500, STRANGER);
    await four.run(4);
    expect(four.sent[0]!.body).toContain('300 m from its anchor, the median of the last 4 own fixes, 1h old.');
  });

  it('uses only the newest anchorFixes own fixes', async () => {
    const { fix, run, pings } = await setup({ anchorFixes: 3 });
    for (let h = 0; h < 5; h++) await fix(h, 0, OWN); // older, out of the window
    for (let h = 5; h < 8; h++) await fix(h, 1000, OWN);
    await fix(8, 1040, STRANGER); // 40 m from the newest three
    await run(8);
    expect(pings()).toHaveLength(0);
  });
});

describe('stranger-ping anchor: weak trailing own fixes are left out', () => {
  /** An own or other fix `meters` north of 0,0 carrying an advertised_rssi. */
  async function rssiFix(s: Awaited<ReturnType<typeof setup>>, hours: number, meters: number, by: string, rssi: number) {
    await s.store.insertFix(
      s.tag.id,
      {
        at: at(hours),
        latitude: north(meters),
        longitude: 0,
        accuracyMeters: 10,
        reportedBy: by,
        details: { advertised_rssi: rssi },
      },
      at(hours)
    );
  }

  /**
   * Five strong own fixes six minutes apart at 0 m, then the owner walks off:
   * one weak own fix 100 m north as the newest. Then a stranger 30 m south.
   */
  async function walkedOff(entry: Partial<TrackerRuleEntry> = {}, defaults: Record<string, number> = {}) {
    const s = await setup(entry, defaults);
    for (let i = 0; i < 5; i++) await rssiFix(s, i * 0.1, 0, OWN, -60);
    await rssiFix(s, 0.5, 100, OWN, -93);
    await s.run(0.5);
    await rssiFix(s, 0.6, -30, STRANGER, -70);
    await s.run(0.6);
    return s;
  }

  it('a stranger 30 m from the cluster opens nothing, with the defaults and with anchorFixes: 1', async () => {
    for (const entry of [{}, { anchorFixes: 1 }, { anchorFixes: 2 }]) {
      const { sent, pings } = await walkedOff(entry);
      expect(pings()).toHaveLength(0);
      expect(sent).toHaveLength(0);
    }
  });

  it('the anchor is the cluster, not the weak fix', async () => {
    for (const [entry, what] of [
      [{ anchorFixes: 1 }, 'the last own fix'],
      [{}, 'the median of the last 5 own fixes'],
    ] as const) {
      const s = await walkedOff(entry);
      await rssiFix(s, 0.7, -200, STRANGER, -70); // 200 m from the cluster, 300 m from the weak fix
      await s.run(0.7);
      expect(s.pings()).toHaveLength(1);
      expect(s.sent[0]!.body).toContain(`200 m from its anchor, ${what},`);
    }
  });

  it('ignoreWeakOwnFixes: false with anchorFixes: 1 takes the weak fix as the anchor and opens', async () => {
    const perTracker = await walkedOff({ anchorFixes: 1, ignoreWeakOwnFixes: false });
    expect(perTracker.pings()).toHaveLength(1);
    expect(perTracker.sent[0]!.body).toContain('130 m from its anchor, the last own fix,');

    const viaDefaults = await walkedOff({ anchorFixes: 1 }, { ignoreWeakOwnFixes: false } as unknown as Record<string, number>);
    expect(viaDefaults.pings()).toHaveLength(1);
  });

  it('a single own fix, weak, is still the anchor', async () => {
    const s = await setup();
    await rssiFix(s, 0, 0, OWN, -95);
    await rssiFix(s, 0.2, 120, STRANGER, -70);
    await s.run(0.2);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('120 m from its anchor, the last own fix,');
  });

  it('own fixes with no rssi at all behave as before: a stray one is the anchor with anchorFixes: 1', async () => {
    const s = await setup({ anchorFixes: 1 });
    for (let h = 0; h < 5; h++) await s.fix(h * 0.1, 0, OWN);
    await s.fix(0.5, 100, OWN);
    await s.fix(0.6, -30, STRANGER);
    await s.run(0.6);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('130 m from its anchor, the last own fix,');
  });
});

describe('pickAnchorFixes', () => {
  const WEAK = { ignoreWeakOwnFixes: true, weakRssi: -88, weakDropDb: 10, weakWindowMinutes: 30, movingSpeed: 1 };
  const row = (id: string, minutes: number, rssi: number | null) =>
    ({
      id,
      fix_at: new Date(at(0).getTime() + minutes * 60_000),
      details: rssi === null ? {} : { advertised_rssi: rssi },
    }) as unknown as FixRow;

  it('drops weak trailing fixes and still fills anchorFixes from the ones read', () => {
    const newestFirst = [row('w', 30, -93), row('c', 20, -60), row('b', 10, -61), row('a', 0, -62)];
    expect(pickAnchorFixes(newestFirst, 2, WEAK).map((f) => f.id)).toEqual(['c', 'b']);
    expect(pickAnchorFixes(newestFirst, 2, { ...WEAK, ignoreWeakOwnFixes: false }).map((f) => f.id)).toEqual(['w', 'c']);
  });

  it('reads more own fixes than anchorFixes when on, capped', () => {
    expect(anchorFetchCount(1, WEAK)).toBe(6);
    expect(anchorFetchCount(5, WEAK)).toBe(18);
    expect(anchorFetchCount(50, WEAK)).toBe(ANCHOR_FETCH_CAP);
    expect(anchorFetchCount(500, WEAK)).toBe(500);
    expect(anchorFetchCount(5, { ignoreWeakOwnFixes: false })).toBe(5);
  });
});

describe('componentMedian', () => {
  it('takes each component on its own; an odd count is the middle value', () => {
    expect(componentMedian([
      { latitude: 3, longitude: -1 },
      { latitude: 1, longitude: 7 },
      { latitude: 2, longitude: 4 },
    ])).toEqual({ latitude: 2, longitude: 4 });
  });

  it('an even count is the mean of the two middle values', () => {
    expect(componentMedian([
      { latitude: 10, longitude: 30 },
      { latitude: 1, longitude: -5 },
      { latitude: 3, longitude: 20 },
      { latitude: 2, longitude: 10 },
    ])).toEqual({ latitude: 2.5, longitude: 15 });
    expect(componentMedian([
      { latitude: 0, longitude: 0 },
      { latitude: 4, longitude: -2 },
    ])).toEqual({ latitude: 2, longitude: -1 });
  });

  it('one point is itself, none is null', () => {
    expect(componentMedian([{ latitude: 1.5, longitude: -2.5 }])).toEqual({ latitude: 1.5, longitude: -2.5 });
    expect(componentMedian([])).toBeNull();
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

describe('stranger-ping closes when later fixes are back at the anchor', () => {
  /** Own fix at 0 m, then a stranger 500 m off opens it (announced). */
  async function opened(entry: Partial<TrackerRuleEntry> = {}, defaults: Record<string, number> = {}) {
    const s = await setup(entry, defaults);
    await s.fix(0, 0, OWN);
    await s.fix(1, 500, STRANGER);
    await s.run(1);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    return s;
  }

  it('two other fixes in a row within their bounds of the anchor close it, with one notice', async () => {
    const { sent, fix, run, pings } = await opened();
    await fix(2, 20, STRANGER);
    await run(2);
    expect(pings()[0]!.closed_at).toBeNull();
    // Unchanged: 480 m from the fix last announced, so it is announced as a move.
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ priority: 'notice', title: 'EXAMPLE bag: reported again, moved, 20 m from its anchor' });
    await fix(3, 30, STRANGER);
    await run(3);
    expect(pings()[0]!.closed_at).toEqual(at(3));
    expect(sent).toHaveLength(3);
    // The move and the close are notices.
    expect(sent.filter((x) => x.priority === 'notice')).toHaveLength(2);
    expect(sent[2]).toMatchObject({
      priority: 'notice',
      title: 'EXAMPLE bag: reported back within 105 m of its anchor by another phone',
    });
    expect(sent[2]!.body).toContain('Rule: stranger-ping.');
    expect(sent[2]!.body).toContain('The last 2 polled fixes are within 105 m of its anchor, the last own fix, 3h old.');
    await run(4);
    expect(sent).toHaveLength(3);
  });

  it('closes without a notice when the open was never announced', async () => {
    const s = await setup();
    // An engine with no notifier opens it unannounced.
    const quiet = new ConditionEngine(s.store, null, silentLog);
    await s.fix(0, 0, OWN);
    await s.fix(1, 500, STRANGER);
    await quiet.evaluate(await s.store.listTrackers(), s.rules, at(1));
    expect(s.pings()).toHaveLength(1);
    expect(s.pings()[0]!.announced_at).toBeNull();
    await s.fix(2, 20, STRANGER);
    await s.fix(3, 30, STRANGER);
    await quiet.evaluate(await s.store.listTrackers(), s.rules, at(3));
    expect(s.pings()[0]!.closed_at).toEqual(at(3));
    expect(s.sent).toHaveLength(0);
  });

  it('one other fix within jitter is not enough with the default closeFixes: 2, and is with closeFixes: 1', async () => {
    const two = await opened();
    await two.fix(2, 20, STRANGER);
    await two.run(2);
    await two.run(5);
    expect(two.pings()[0]!.closed_at).toBeNull();

    const one = await opened({ closeFixes: 1 });
    await one.fix(2, 20, STRANGER);
    await one.run(2);
    expect(one.pings()[0]!.closed_at).toEqual(at(2));
    expect(one.sent.at(-1)!.body).toContain('The last polled fix is within 105 m of its anchor');

    const viaDefaults = await opened({}, { closeFixes: 1 });
    await viaDefaults.fix(2, 20, STRANGER);
    await viaDefaults.run(2);
    expect(viaDefaults.pings()[0]!.closed_at).toEqual(at(2));
  });

  it('an other fix beyond jitter breaks the run', async () => {
    const { fix, run, pings } = await opened();
    await fix(2, 20, STRANGER);
    await run(2);
    await fix(3, 200, STRANGER); // beyond jitter of the anchor
    await run(3);
    await fix(4, 10, STRANGER); // within, but the one before it is not
    await run(4);
    expect(pings()[0]!.closed_at).toBeNull();
    await fix(5, 15, STRANGER); // now two in a row
    await run(5);
    expect(pings()[0]!.closed_at).toEqual(at(5));
  });

  it('a fix with no reporter breaks the run', async () => {
    const { fix, run, pings } = await opened();
    await fix(2, 20, STRANGER);
    await fix(3, 0, null);
    await run(3);
    await fix(4, 10, STRANGER);
    await run(4);
    expect(pings()[0]!.closed_at).toBeNull();
  });

  it('history fixes between the qualifying fixes neither count nor break the run', async () => {
    const { fix, historyFix, run, pings, sent } = await opened();
    await fix(2, 20, STRANGER);
    await run(2);
    await historyFix(2.5, 4000); // far off, but from history
    await run(2.5);
    expect(pings()[0]!.closed_at).toBeNull();
    await historyFix(2.7, 0); // at the anchor, but from history: does not count
    await run(2.7);
    expect(pings()[0]!.closed_at).toBeNull();
    await fix(3, 30, STRANGER);
    await historyFix(3.5, 4000); // the newest fix is from history again
    await run(3.5);
    expect(pings()[0]!.closed_at).toEqual(at(3.5));
    expect(sent.at(-1)!.title).toBe('EXAMPLE bag: reported back within 105 m of its anchor by another phone');
  });

  it('after it closes, a new outlying other fix opens a new one', async () => {
    const { fix, run, pings, sent } = await opened();
    await fix(2, 20, STRANGER);
    await fix(3, 30, STRANGER);
    await run(3);
    expect(pings()[0]!.closed_at).toEqual(at(3));
    await fix(4, 600, STRANGER);
    await run(4);
    expect(pings()).toHaveLength(2);
    expect(pings()[1]!.closed_at).toBeNull();
    expect(sent.at(-1)).toMatchObject({
      priority: 'interrupt',
      title: 'EXAMPLE bag: another phone reported it 600 m from its anchor',
    });
  });

  it('the ceiling is the distance test for closing a fix with no signal reading', async () => {
    const { fix, run, pings } = await opened({ jitterMeters: 40 });
    await fix(2, 80, STRANGER);
    await fix(3, 30, STRANGER);
    await run(3);
    expect(pings()[0]!.closed_at).toBeNull(); // 80 m is beyond 40 + the ±30 m anchor
    await fix(4, 65, STRANGER);
    await run(4);
    expect(pings()[0]!.closed_at).toEqual(at(4));
  });

  it('isBackAtAnchor: an own fix inside the run counts as within; the newest must be other', () => {
    const anchor = { latitude: 0, longitude: 0 };
    const f = (meters: number, by: string | null) => ({ latitude: north(meters), longitude: 0, reported_by: by }) as FixRow;
    const classOf = (x: FixRow) => (x.reported_by === OWN ? 'own' : x.reported_by === null ? 'unknown' : 'other');
    const flat = (m: number) => (x: FixRow) => ({ point: x, meters: m });
    expect(isBackAtAnchor([f(10, STRANGER), f(900, OWN)], classOf, anchor, flat(75), 2)).toBe(true);
    expect(isBackAtAnchor([f(900, OWN), f(10, STRANGER)], classOf, anchor, flat(75), 2)).toBe(false); // newest must be other
    expect(isBackAtAnchor([f(10, STRANGER)], classOf, anchor, flat(75), 2)).toBe(false); // too few
    expect(isBackAtAnchor([f(10, STRANGER), f(10, null)], classOf, anchor, flat(75), 2)).toBe(false);
    const edge = f(74, STRANGER);
    const exact = haversineMeters(edge, anchor);
    expect(isBackAtAnchor([edge], classOf, anchor, flat(exact), 1)).toBe(true); // at the bound is within
    expect(isBackAtAnchor([edge], classOf, anchor, flat(exact - 0.01), 1)).toBe(false);
  });

  it('isBackAtAnchor tests each fix against its own bound', () => {
    const anchor = { latitude: 0, longitude: 0 };
    const f = (meters: number, bound: number) =>
      ({ latitude: north(meters), longitude: 0, reported_by: STRANGER, accuracy_meters: bound }) as FixRow;
    const classOf = () => 'other' as const;
    const boundOf = (x: FixRow) => ({ point: x, meters: x.accuracy_meters! });
    expect(isBackAtAnchor([f(100, 150), f(40, 50)], classOf, anchor, boundOf, 2)).toBe(true);
    expect(isBackAtAnchor([f(100, 50), f(40, 150)], classOf, anchor, boundOf, 2)).toBe(false);
  });

  it('a condition already open when the rule first runs closes on the first poll, with no new fix', async () => {
    const s = await setup();
    // Seed the store as an older version left it: fixes on record, and an
    // announced stranger-ping still open although the newest fixes are back.
    await s.fix(0, 0, OWN);
    await s.fix(1, 500, STRANGER);
    await s.fix(2, 20, STRANGER);
    const newest = await s.fix(3, 30, STRANGER);
    const tag = (await s.store.getTracker(s.tag.id))!;
    const opening = s.store.fixes.find((f) => f.fix_at.getTime() === at(1).getTime())!;
    const seeded = await s.store.openCondition({
      trackerId: tag.id,
      rule: 'stranger-ping',
      priority: 'interrupt',
      openedAt: at(1),
      openedFixId: opening.id,
    });
    await s.store.markAnnounced(seeded.id, at(1), opening.id);
    expect(newest).not.toBeNull();

    // A restart: a fresh engine and poller over the same store. The vendor
    // reports the fix already stored, so the poll stores nothing new.
    const sent: NotifyInput[] = [];
    const engine = new ConditionEngine(s.store, { send: async (i) => void sent.push(i) }, silentLog);
    const tagAnswer: ProviderTracker = {
      providerTrackerId: 'tag',
      name: 'EXAMPLE bag',
      kind: 'TILE',
      isReporter: false,
      lastFix: { at: at(3), latitude: north(30), longitude: 0, accuracyMeters: 500, reportedBy: STRANGER, details: {} },
    };
    const phoneAnswer: ProviderTracker = {
      providerTrackerId: 'phone',
      name: 'EXAMPLE phone',
      kind: 'PHONE',
      isReporter: true,
      lastFix: null,
    };
    const poller = new TrackerPoller(
      [{ id: 'tile', listTrackers: async () => [phoneAnswer, tagAnswer] }],
      s.store,
      engine,
      { current: async () => s.rules },
      async () => {},
      silentLog
    );
    const result = await poller.pollOnce(at(3.1));
    expect(result).toMatchObject({ ok: true, newFixes: 0 });
    expect(s.pings()).toHaveLength(1);
    expect(s.pings()[0]!.closed_at).toEqual(at(3.1));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      priority: 'notice',
      title: 'EXAMPLE bag: reported back within 105 m of its anchor by another phone',
    });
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

describe('stranger-ping: the per-fix signal bound', () => {
  /** A fix `meters` north of 0,0 with an accuracy and the given details. */
  async function detailed(
    s: Awaited<ReturnType<typeof setup>>,
    hours: number,
    meters: number,
    by: string | null,
    accuracyMeters: number | null,
    details: Record<string, unknown>
  ) {
    await s.store.insertFix(
      s.tag.id,
      { at: at(hours), latitude: north(meters), longitude: 0, accuracyMeters, reportedBy: by, details },
      at(hours)
    );
  }

  it('a strong, precise report 60 m off opens with the default ceiling; a faint one does not', async () => {
    const strong = await setup();
    await detailed(strong, 0, 0, OWN, 5, { advertised_rssi: -60 });
    // bound max(30, 20 + 5) = 30, plus the ±30 m of a one-fix anchor: 60
    await detailed(strong, 1, 70, STRANGER, 5, { advertised_rssi: -60 });
    await strong.run(1);
    expect(strong.pings()).toHaveLength(1);
    expect(strong.sent[0]!.body).toContain('70 m from its anchor, the last own fix, 1h old.');
    expect(strong.sent[0]!.body).toContain("The bound for this fix, from its signal, accuracy and the phone's motion, is 30 m; anchor ±30 m.");

    const faint = await setup();
    await detailed(faint, 0, 0, OWN, 5, { advertised_rssi: -60 });
    await detailed(faint, 1, 70, STRANGER, 5, { advertised_rssi: -95 }); // bound min(75, 164.4 + 5) = 75
    await faint.run(1);
    expect(faint.pings()).toHaveLength(0);
  });

  it('a long-range tag parked on a street: faint reports from passing phones stay under a 200 m ceiling', async () => {
    const s = await setup({ ceilingMeters: 200 });
    await detailed(s, 0, 0, OWN, 5, { advertised_rssi: -60 });
    // Passing phones up to about 140 m away, each faint, each with a small accuracy.
    const reports: [number, number][] = [
      [140, -100],
      [-120, -97],
      [90, -90],
      [-60, -84],
    ];
    for (const [i, [meters, rssi]] of reports.entries()) {
      await detailed(s, 1 + i, meters, STRANGER, 8, { advertised_rssi: rssi });
      await s.run(1 + i);
    }
    expect(s.pings()).toHaveLength(0);
    // A strong report from right beside the car, 150 m from where it was left: it moved.
    await detailed(s, 6, 150, STRANGER, 5, { advertised_rssi: -65 }); // bound 40.6 + 5
    await s.run(6);
    expect(s.pings()).toHaveLength(1);
  });

  it('a fix with no signal reading or no accuracy is tested against the ceiling', async () => {
    for (const [details, accuracy] of [
      [{ advertised_rssi: 0 }, 5],
      [{}, 5],
      [{ advertised_rssi: -60 }, null],
    ] as const) {
      const s = await setup();
      await detailed(s, 0, 0, OWN, 5, { advertised_rssi: -60 });
      await detailed(s, 1, 100, STRANGER, accuracy, details); // within 75 + 30
      await s.run(1);
      expect(s.pings()).toHaveLength(0);
      await detailed(s, 2, 110, STRANGER, accuracy, details);
      await s.run(2);
      expect(s.pings()).toHaveLength(1);
      expect(s.sent[0]!.body).toContain('is 75 m; anchor ±30 m.');
    }
  });

  it('closing tests each fix against its own bound, and the notice states the largest', async () => {
    const s = await setup({ ceilingMeters: 200 });
    await detailed(s, 0, 0, OWN, 5, { advertised_rssi: -60 });
    await detailed(s, 1, 500, STRANGER, 5, { advertised_rssi: -60 });
    await s.run(1);
    expect(s.pings()).toHaveLength(1);
    // 100 m off with a strong signal (bound 30, + 30 for the anchor): not back yet.
    await detailed(s, 2, 100, STRANGER, 5, { advertised_rssi: -60 });
    await detailed(s, 3, 20, STRANGER, 5, { advertised_rssi: -60 });
    await s.run(3);
    expect(s.pings()[0]!.closed_at).toBeNull();
    // 100 m off with a faint one (bound 170.25), then 20 m strong (bound 30): back.
    await detailed(s, 4, 100, STRANGER, 10, { advertised_rssi: -94 });
    await detailed(s, 5, 20, STRANGER, 5, { advertised_rssi: -60 });
    await s.run(5);
    expect(s.pings()[0]!.closed_at).toEqual(at(5));
    expect(s.sent.at(-1)).toMatchObject({
      priority: 'notice',
      title: 'EXAMPLE bag: reported back within 200 m of its anchor by another phone',
    });
    // The largest bound plus the anchor's radius: 170.25 + 30.
    expect(s.sent.at(-1)!.body).toContain('The last 2 polled fixes are within 200 m of its anchor');
  });

  it('the move re-announce compares two fixes against the ceiling, not one fix’s bound', async () => {
    const s = await setup();
    await detailed(s, 0, 0, OWN, 5, { advertised_rssi: -60 });
    await detailed(s, 1, 500, STRANGER, 5, { advertised_rssi: -60 });
    await s.run(1);
    expect(s.sent).toHaveLength(1);
    await detailed(s, 2, 560, STRANGER, 5, { advertised_rssi: -60 }); // 60 m on: under 75
    await s.run(2);
    expect(s.sent).toHaveLength(1);
    await detailed(s, 3, 590, STRANGER, 5, { advertised_rssi: -60 }); // 90 m on: over 75
    await s.run(3);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]!.title).toBe('EXAMPLE bag: reported again, moved, 590 m from its anchor');
  });
});

describe('stranger-ping anchor: a moving own fix with no usable signal is left out', () => {
  async function detailed(
    s: Awaited<ReturnType<typeof setup>>,
    minutes: number,
    meters: number,
    by: string,
    details: Record<string, unknown>
  ) {
    await s.store.insertFix(
      s.tag.id,
      { at: new Date(at(0).getTime() + minutes * 60_000), latitude: north(meters), longitude: 0, accuracyMeters: 8, reportedBy: by, details },
      new Date(at(0).getTime() + minutes * 60_000)
    );
  }

  /**
   * The owner parks and the phone reports the tag beside it (no reading, still),
   * then two minutes later reports it again while walking away, 115 m off (no
   * reading, 2.8 m/s). Later a passing phone reports it 20 m the other side.
   */
  async function walkedAway(entry: Partial<TrackerRuleEntry> = {}) {
    const s = await setup(entry);
    await detailed(s, 0, 0, OWN, { advertised_rssi: 0, speed: 0 });
    await detailed(s, 2, 115, OWN, { advertised_rssi: 0, speed: 2.78 });
    await s.run(0.05);
    await detailed(s, 60, -20, STRANGER, { advertised_rssi: -95 });
    await s.run(1);
    return s;
  }

  it('the walk-away fix does not enter the anchor: a stranger near where it was parked opens nothing', async () => {
    for (const ceilingMeters of [30, 75, 200]) {
      const s = await walkedAway({ ceilingMeters });
      expect(s.pings()).toHaveLength(0);
    }
    // The anchor is the parked fix: a stranger well past the bound reports its distance from there.
    const s = await walkedAway({ ceilingMeters: 30 });
    await detailed(s, 120, -100, STRANGER, { advertised_rssi: -60 });
    await s.run(2);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('100 m from its anchor, the last own fix,');
  });

  it('with ignoreWeakOwnFixes: false the walk-away fix is in the anchor, halfway between, and widens it', async () => {
    const s = await walkedAway({ ceilingMeters: 30, ignoreWeakOwnFixes: false });
    // The two own fixes disagree, so the anchor is only good to ±58 m: the stranger 78 m off fits.
    expect(s.pings()).toHaveLength(0);
    await detailed(s, 120, -100, STRANGER, { advertised_rssi: -60 });
    await s.run(2);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('158 m from its anchor, the median of the last 2 own fixes,');
    expect(s.sent[0]!.body).toContain('anchor ±58 m.');
  });

  it('a strong moving own fix stays in: the owner drove off with it', async () => {
    const s = await setup({ anchorFixes: 1 });
    await detailed(s, 0, 0, OWN, { advertised_rssi: -55, speed: 0 });
    await detailed(s, 10, 3000, OWN, { advertised_rssi: -50, speed: 12 });
    await detailed(s, 20, 6000, OWN, { advertised_rssi: -52, speed: 13 });
    await detailed(s, 30, 6040, STRANGER, { advertised_rssi: -75 });
    await s.run(0.5);
    expect(s.pings()).toHaveLength(0); // the anchor moved with the car to its newest own fix
  });

  it('pickAnchorFixes leaves the walk-away fix out and keeps the parked one', () => {
    const WEAK = { ignoreWeakOwnFixes: true, weakRssi: -88, weakDropDb: 10, weakWindowMinutes: 30, movingSpeed: 1 };
    const row = (id: string, minutes: number, details: Record<string, unknown>) =>
      ({ id, fix_at: new Date(at(0).getTime() + minutes * 60_000), details }) as unknown as FixRow;
    const newestFirst = [
      row('faint-passing', 360, { advertised_rssi: -90, speed: 3.2 }),
      row('walking', 2, { advertised_rssi: 0, speed: 2.78 }),
      row('parked', 0, { advertised_rssi: 0, speed: 0 }),
    ];
    expect(pickAnchorFixes(newestFirst, 5, WEAK).map((f) => f.id)).toEqual(['parked']);
    expect(pickAnchorFixes(newestFirst, 5, { ...WEAK, ignoreWeakOwnFixes: false }).map((f) => f.id)).toEqual([
      'faint-passing',
      'walking',
      'parked',
    ]);
    // Every own fix moving and unsignaled: the anchor falls back to them as they are.
    expect(pickAnchorFixes(newestFirst.slice(0, 2), 5, WEAK).map((f) => f.id)).toEqual(['faint-passing', 'walking']);
  });
});

describe('stranger-ping: the anchor as a circle', () => {
  async function detailed(
    s: Awaited<ReturnType<typeof setup>>,
    hours: number,
    meters: number,
    by: string,
    details: Record<string, unknown>,
    accuracyMeters = 8
  ) {
    await s.store.insertFix(
      s.tag.id,
      { at: at(hours), latitude: north(meters), longitude: 0, accuracyMeters, reportedBy: by, details },
      at(hours)
    );
  }

  it('five tight own fixes at rest, with a coarse accuracy, give the 15 m floor', async () => {
    const s = await setup();
    // An owner's phone at rest repeats one position with a coarse accuracy.
    for (let i = 0; i < 5; i++) await detailed(s, i * 0.1, i % 2, OWN, { advertised_rssi: -60 }, 150);
    await detailed(s, 1, 40, STRANGER, { advertised_rssi: -60 }, 5); // bound 30 + 15 = 45
    await s.run(1);
    expect(s.pings()).toHaveLength(0);
    await detailed(s, 2, 50, STRANGER, { advertised_rssi: -60 }, 5);
    await s.run(2);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('is 30 m; anchor ±15 m.');
  });

  it('a strong report taken 18 s after the phone heard it, with no speed, gets the lag allowance', async () => {
    const lagged = (hours: number) => ({
      advertised_rssi: -65,
      speed: -1,
      discovery_timestamp: at(hours).getTime() - 18_000,
    });
    const s = await setup({ ceilingMeters: 200 });
    await detailed(s, 0, 0, OWN, { advertised_rssi: 0, speed: 0 });
    // bound 40.6 + 8 + 54 = 102.6, plus the ±30 m anchor
    await detailed(s, 1, 100, STRANGER, lagged(1));
    await s.run(1);
    expect(s.pings()).toHaveLength(0);
    // The same report heard as the fix was taken: 48.6 + 30 = 78.6, so 100 m opens.
    const prompt = await setup({ ceilingMeters: 200 });
    await detailed(prompt, 0, 0, OWN, { advertised_rssi: 0, speed: 0 });
    await detailed(prompt, 1, 100, STRANGER, { advertised_rssi: -65, speed: -1, discovery_timestamp: at(1).getTime() });
    await prompt.run(1);
    expect(prompt.pings()).toHaveLength(1);
  });

  it('with no own fix, the oldest polled fix is the anchor and its bound is the radius', async () => {
    const s = await setup();
    await detailed(s, 0, 0, STRANGER, { advertised_rssi: -60 }, 5); // radius 30
    await detailed(s, 1, 50, STRANGER, { advertised_rssi: -60 }, 5); // 30 + 30 = 60
    await s.run(1);
    expect(s.pings()).toHaveLength(0);
    await detailed(s, 2, 70, STRANGER, { advertised_rssi: -60 }, 5);
    await s.run(2);
    expect(s.pings()).toHaveLength(1);
    expect(s.sent[0]!.body).toContain('the oldest stored fix (no own fix on record)');
    expect(s.sent[0]!.body).toContain('anchor ±30 m.');
  });
});

describe('stranger-ping: the reporting phone\u2019s motion', () => {
  /** A stranger fix `meters` north, from a phone moving `speed` m/s on `course`, heard `lag` s after its position. */
  async function movingFix(
    s: Awaited<ReturnType<typeof setup>>,
    hours: number,
    meters: number,
    speed: number,
    course: number,
    lag: number
  ) {
    await s.store.insertFix(
      s.tag.id,
      {
        at: at(hours),
        latitude: north(meters),
        longitude: 0,
        accuracyMeters: 4,
        reportedBy: STRANGER,
        details: {
          advertised_rssi: -88,
          speed,
          course,
          speed_accuracy: 0.5,
          course_accuracy: 3,
          discovery_timestamp: at(hours).getTime() + lag * 1000,
        },
      },
      at(hours)
    );
  }

  it('a report taken before a passing car heard the tracker is tested where the phone was when it heard it', async () => {
    // Reported 180 m south, heading north at 7 m/s, heard 15 s later: 75 m south when it heard it.
    const s = await setup({ ceilingMeters: 100 });
    await s.fix(0, 0, OWN);
    await movingFix(s, 1, -180, 7, 0, 15);
    await s.run(1);
    expect(s.pings()).toHaveLength(0);

    // The same report heading south: it was 285 m south when it heard it.
    const away = await setup({ ceilingMeters: 100 });
    await away.fix(0, 0, OWN);
    await movingFix(away, 1, -180, 7, 180, 15);
    await away.run(1);
    expect(away.pings()).toHaveLength(1);
    expect(away.sent[0]!.body).toContain('285 m from its anchor');
    expect(away.sent[0]!.body).toContain(
      "The fix was moved 105 m along the reporting phone's course, to where it was when it heard the tracker."
    );
  });

  it('with no course the whole lag is allowed, after the ceiling', async () => {
    // 150 m off, 7 m/s for 15 s with no course: 100 + 105 + 30 = 235 m of reach.
    const s = await setup({ ceilingMeters: 100 });
    await s.fix(0, 0, OWN);
    await movingFix(s, 1, 200, 7, -1, 15);
    await s.run(1);
    expect(s.pings()).toHaveLength(0);
    await movingFix(s, 2, 250, 7, -1, 15);
    await s.run(2);
    expect(s.pings()).toHaveLength(1);
  });

  it('closing tests each fix from its moved point', async () => {
    const s = await setup({ ceilingMeters: 60, closeFixes: 1 });
    await s.fix(0, 0, OWN);
    await s.fix(1, 500, STRANGER);
    await s.run(1);
    expect(s.pings()).toHaveLength(1);
    // Reported 150 m north heading south at 10 m/s, heard 12 s later: 30 m north.
    await movingFix(s, 2, 150, 10, 180, 12);
    await s.run(2);
    expect(s.pings()[0]!.closed_at).toEqual(at(2));
  });
});
