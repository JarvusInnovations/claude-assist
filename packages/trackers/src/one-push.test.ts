/**
 * One push per event, and a move as a notice. specs/modules/trackers.md,
 * "Rules and alerts", "One push per event" and the stranger-ping bullet.
 * Every id, name and coordinate is invented.
 */

import { describe, expect, it } from 'bun:test';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine, groupMessage, groupPushEvents, message, type EventFix } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { parseRules } from './rules-file.js';
import { at, north, silentLog } from './test-helpers.js';
import type { Rules, TrackerRow } from './types.js';

const OWN = 'fake-own-phone';
const STRANGER = 'fake-stranger-phone';
const OTHER_STRANGER = 'fake-other-stranger-phone';
const SECOND = 1000;
const F = at(1);
const after = (base: Date, ms: number) => new Date(base.getTime() + ms);

const NAMES = ['EXAMPLE bag', 'EXAMPLE keys', 'EXAMPLE wallet'];

async function setup() {
  const store = new MemoryTrackerStore();
  const sent: NotifyInput[] = [];
  let failNext = 0;
  const engine = new ConditionEngine(
    store,
    {
      send: async (i) => {
        if (failNext > 0) {
          failNext--;
          throw new Error('fake delivery failure');
        }
        sent.push(i);
      },
    },
    silentLog
  );
  const phone = await store.upsertTracker(
    { provider: 'tile', providerTrackerId: 'phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true },
    at(0)
  );
  await store.learnOwnReporter('tile', OWN, phone.id, at(0));
  const tags: TrackerRow[] = [];
  for (const [i, name] of NAMES.entries()) {
    tags.push(
      await store.upsertTracker({ provider: 'tile', providerTrackerId: `tag-${i}`, name, kind: 'TILE', isReporter: false }, at(0))
    );
  }
  const rules: Rules = parseRules({
    trackers: NAMES.map((name) => ({ match: { name }, staleHours: 10_000 })),
    defaults: { remindHours: 24 },
  });
  /** A fix of tag `i`, `meters` north of 0,0 (east offset in meters optional). */
  const tagFix = (i: number, when: Date, meters: number, by: string | null, eastMeters = 0) =>
    store.insertFix(
      tags[i]!.id,
      { at: when, latitude: north(meters), longitude: north(eastMeters), accuracyMeters: 500, reportedBy: by, details: {} },
      when
    );
  const run = async (when: Date) => engine.evaluate(await store.listTrackers(), rules, when);
  const pings = () => store.conditions.filter((c) => c.rule === 'stranger-ping');
  // Every tag's anchor: the owner's phone heard it at 0,0 at the start.
  for (let i = 0; i < tags.length; i++) await tagFix(i, at(0), 0, OWN);
  return { store, sent, engine, tags, rules, tagFix, run, pings, fail: (n: number) => (failNext = n) };
}

describe('one push per event', () => {
  it('three trackers opened off one stranger’s report send one interrupt naming all three', async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) await s.tagFix(i, F, 800 + i * 5, STRANGER);
    const summary = await s.run(F);
    expect(s.pings()).toHaveLength(3); // conditions still open per tracker
    expect(s.pings().every((c) => c.announced_at?.getTime() === F.getTime())).toBe(true);
    expect(summary).toMatchObject({ opened: 3, notified: 1 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.priority).toBe('interrupt');
    expect(s.sent[0]!.title).toBe(
      'EXAMPLE bag, EXAMPLE keys and EXAMPLE wallet: another phone reported them away from their anchors'
    );
    for (const [i, name] of NAMES.entries()) {
      expect(s.sent[0]!.body).toContain(`${name}: another phone reported it ${800 + i * 5} m from its anchor.`);
    }
    expect(s.sent[0]!.url).toBeDefined();
    // Announced: nothing is sent again on the next evaluation.
    await s.run(after(F, 5 * 60 * SECOND));
    expect(s.sent).toHaveLength(1);
  });

  it('different reporters within 60 s and within withOwnerMeters of each other are one event', async () => {
    const s = await setup();
    await s.tagFix(0, F, 800, STRANGER);
    await s.tagFix(1, after(F, 40 * SECOND), 850, OTHER_STRANGER); // 50 m and 40 s off
    await s.run(after(F, 40 * SECOND));
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.title).toBe('EXAMPLE bag and EXAMPLE keys: another phone reported them away from their anchors');
  });

  it('fixes far apart, or more than 60 s apart, each send their own push', async () => {
    const far = await setup();
    await far.tagFix(0, F, 800, STRANGER);
    await far.tagFix(1, F, 5000, OTHER_STRANGER);
    await far.run(F);
    expect(far.sent.map((x) => x.title)).toEqual([
      'EXAMPLE bag: another phone reported it 800 m from its anchor',
      'EXAMPLE keys: another phone reported it 5000 m from its anchor',
    ]);

    const late = await setup();
    await late.tagFix(0, F, 800, STRANGER);
    await late.tagFix(1, after(F, 61 * SECOND), 800, OTHER_STRANGER);
    await late.run(after(F, 61 * SECOND));
    expect(late.sent).toHaveLength(2);
  });

  it('the same reporter at the same fix time is one event however far apart the positions read', async () => {
    const s = await setup();
    await s.tagFix(0, F, 800, STRANGER);
    await s.tagFix(1, F, 2000, STRANGER);
    await s.run(F);
    expect(s.sent).toHaveLength(1);
  });

  it('a failed grouped push leaves every tracker unannounced, and the retry is grouped again', async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) await s.tagFix(i, F, 800, STRANGER);
    s.fail(1);
    await s.run(F);
    expect(s.sent).toHaveLength(0);
    expect(s.pings()).toHaveLength(3);
    expect(s.pings().every((c) => c.announced_at === null)).toBe(true);
    await s.run(after(F, 5 * 60 * SECOND));
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.priority).toBe('interrupt');
    expect(s.sent[0]!.title).toContain('EXAMPLE bag, EXAMPLE keys and EXAMPLE wallet');
    expect(s.pings().every((c) => c.announced_at !== null)).toBe(true);
  });

  it('a move and an open off one report: one push, at the open’s interrupt', async () => {
    const s = await setup();
    await s.tagFix(0, F, 800, STRANGER);
    await s.run(F); // the bag opens alone
    expect(s.sent).toHaveLength(1);
    const F2 = at(2);
    await s.tagFix(0, F2, 3000, STRANGER); // the bag moved
    await s.tagFix(1, F2, 3010, STRANGER); // the keys open beside it
    await s.run(F2);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]!.priority).toBe('interrupt');
    expect(s.sent[1]!.title).toBe('EXAMPLE bag and EXAMPLE keys: another phone reported them away from their anchors');
    expect(s.sent[1]!.body).toContain('EXAMPLE bag: reported again, moved, 3000 m from its anchor.');
    expect(s.sent[1]!.body).toContain('EXAMPLE keys: another phone reported it 3010 m from its anchor.');
  });

  it('moves off one report together: one notice', async () => {
    const s = await setup();
    for (let i = 0; i < 2; i++) await s.tagFix(i, F, 800, STRANGER);
    await s.run(F);
    const F2 = at(2);
    for (let i = 0; i < 2; i++) await s.tagFix(i, F2, 3000, STRANGER);
    await s.run(F2);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toMatchObject({
      priority: 'notice',
      title: 'EXAMPLE bag and EXAMPLE keys: reported again, moved, away from their anchors',
    });
    expect(s.pings().every((c) => c.announced_at?.getTime() === F2.getTime())).toBe(true);
  });

  it('closes are not grouped', async () => {
    const s = await setup();
    for (let i = 0; i < 2; i++) await s.tagFix(i, F, 800, STRANGER);
    await s.run(F);
    for (let i = 0; i < 2; i++) await s.tagFix(i, at(2), 800, OWN);
    await s.run(at(2));
    expect(s.sent.slice(1).map((x) => x.title)).toEqual([
      'EXAMPLE bag: your own phone reported it',
      'EXAMPLE keys: your own phone reported it',
    ]);
  });
});

describe('a move is a notice', () => {
  it('the first open keeps interrupt; the move goes at notice', async () => {
    const s = await setup();
    await s.tagFix(0, F, 800, STRANGER);
    await s.run(F);
    await s.tagFix(0, at(2), 3000, STRANGER);
    await s.run(at(2));
    expect(s.sent.map((x) => x.priority)).toEqual(['interrupt', 'notice']);
    expect(s.sent[1]!.title).toBe('EXAMPLE bag: reported again, moved, 3000 m from its anchor');
  });

  it('message(): move is a notice whatever the condition’s priority; open and fix keep it', () => {
    const tracker = {
      id: 't',
      name: 'EXAMPLE bag',
      first_seen_at: at(0),
      last_fix_id: 'f',
      last_fix_at: F,
      last_latitude: 0,
      last_longitude: 0,
      last_accuracy_meters: 10,
    } as unknown as TrackerRow;
    const condition = { opened_fix_id: 'f', priority: 'interrupt' as const };
    const ctx = { now: F, zoneName: null };
    expect(message('move', 'stranger-ping', tracker, condition, ctx).priority).toBe('notice');
    expect(message('open', 'stranger-ping', tracker, condition, ctx).priority).toBe('interrupt');
    expect(message('fix', 'missing', tracker, condition, ctx).priority).toBe('interrupt');
  });
});

describe('groupPushEvents and groupMessage', () => {
  const fix = (seconds: number, meters: number, by: string | null): EventFix => ({
    fix_at: after(F, seconds * SECOND),
    latitude: north(meters),
    longitude: 0,
    reported_by: by,
  });

  it('is transitive, and keeps the order given', () => {
    // a~b (50 m, 30 s) and b~c (50 m, 30 s), though a and c are 100 m and 60 s apart.
    const items = [
      { fix: fix(0, 0, 'r1'), meters: 75 },
      { fix: fix(0, 5000, 'r9'), meters: 75 },
      { fix: fix(30, 50, 'r2'), meters: 75 },
      { fix: fix(60, 100, 'r3'), meters: 75 },
    ];
    expect(groupPushEvents(items)).toEqual([[0, 2, 3], [1]]);
  });

  it('uses the smaller of the two trackers’ withOwnerMeters', () => {
    const items = [
      { fix: fix(0, 0, 'r1'), meters: 75 },
      { fix: fix(0, 60, 'r2'), meters: 50 },
    ];
    expect(groupPushEvents(items)).toEqual([[0], [1]]);
  });

  it('a fix with no reporter is never the same report as another with none', () => {
    expect(
      groupPushEvents([
        { fix: fix(0, 0, null), meters: 75 },
        { fix: fix(0, 5000, null), meters: 75 },
      ])
    ).toEqual([[0], [1]]);
  });

  it('a group of one is its own push; the map link is the first at the highest priority', () => {
    const one = { priority: 'notice' as const, title: 'A: x', body: 'b' };
    expect(groupMessage([{ tracker: { name: 'A' }, transition: 'move', input: one }])).toBe(one);
    const g = groupMessage([
      { tracker: { name: 'A' }, transition: 'move', input: { priority: 'notice', title: 'A: m', body: 'ba', url: 'u-a' } },
      { tracker: { name: 'B' }, transition: 'open', input: { priority: 'interrupt', title: 'B: o', body: 'bb', url: 'u-b' } },
    ]);
    expect(g).toMatchObject({ priority: 'interrupt', url: 'u-b' });
    expect(g.body).toBe('A: m. ba\n\nB: o. bb');
  });
});
