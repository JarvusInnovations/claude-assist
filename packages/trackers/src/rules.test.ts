import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine, message, type AlertSink } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { formatAge, haversineMeters, isStale, matchRule, zoneVerdict } from './rules.js';
import { RulesFile, RulesFileError, parseRules } from './rules-file.js';
import { ceilingFor } from './bound.js';
import { withOwnerSettings } from './with-owner.js';
import type { Rules } from './types.js';

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => log,
  level: 'silent',
} as unknown as FastifyBaseLogger;

const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-01-01T00:00:00Z');
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

/** ~111 m per 0.001 degree of latitude. */
const HOME = { latitude: 0, longitude: 0, radiusMeters: 150 };

function rules(over: Partial<Rules> = {}): Rules {
  return parseRules({
    zones: { home: HOME },
    trackers: [
      { match: { name: 'EXAMPLE bike' }, staleHours: 24, zone: 'home' },
      { match: { name: 'EXAMPLE keys' }, staleHours: 72 },
    ],
    defaults: { remindHours: 24, defaultAccuracyMeters: 150 },
    ...over,
  });
}

class RecordingSink implements AlertSink {
  sent: NotifyInput[] = [];
  failNext = false;
  async send(input: NotifyInput): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('delivery failed');
    }
    this.sent.push(input);
  }
}

async function setup(name = 'EXAMPLE bike') {
  const store = new MemoryTrackerStore();
  const sink = new RecordingSink();
  const engine = new ConditionEngine(store, sink, log);
  const tracker = await store.upsertTracker(
    { provider: 'tile', providerTrackerId: 'fake-1', name, kind: null, isReporter: false },
    T0
  );
  const fix = async (hours: number, latitude = 0, accuracyMeters: number | null = 20) =>
    store.insertFix(tracker.id, { at: at(hours), latitude, longitude: 0, accuracyMeters, reportedBy: null, details: {} }, at(hours));
  const run = async (hours: number, r = rules()) => engine.evaluate(await store.listTrackers(), r, at(hours));
  return { store, sink, tracker, fix, run };
}

describe('rule arithmetic', () => {
  it('haversine: 0.001° of latitude is about 111 m', () => {
    expect(haversineMeters({ latitude: 0, longitude: 0 }, { latitude: 0.001, longitude: 0 })).toBeCloseTo(111.2, 0);
  });

  it('left-zone: does not open inside radius + accuracy', () => {
    // 0.0025° ≈ 278 m from center: outside the 150 m radius, but inside 150 + 150.
    expect(zoneVerdict({ latitude: 0.0025, longitude: 0, accuracyMeters: 150 }, HOME, 150)).toBe('uncertain');
    // Same distance, a precise fix: clearly outside.
    expect(zoneVerdict({ latitude: 0.0025, longitude: 0, accuracyMeters: 20 }, HOME, 150)).toBe('outside');
    // No accuracy → the default (150) applies.
    expect(zoneVerdict({ latitude: 0.0025, longitude: 0, accuracyMeters: null }, HOME, 150)).toBe('uncertain');
    expect(zoneVerdict({ latitude: 0.001, longitude: 0, accuracyMeters: 500 }, HOME, 150)).toBe('inside');
  });

  it('stale: opens exactly at the threshold, measured from first sight when there is no fix', () => {
    const neverFixed = { last_fix_at: null, first_seen_at: T0 };
    expect(isStale(neverFixed, 24, at(23.99))).toBe(false);
    expect(isStale(neverFixed, 24, at(24))).toBe(true);
    expect(isStale({ last_fix_at: at(10), first_seen_at: T0 }, 24, at(33))).toBe(false);
    expect(isStale({ last_fix_at: at(10), first_seen_at: T0 }, 24, at(34))).toBe(true);
  });

  it('matches by id exactly or by name case-insensitively; unlisted is null', () => {
    const r = parseRules({ trackers: [{ match: { id: 'fake-9' } }, { match: { name: 'example KEYS' } }] });
    expect(matchRule({ name: 'x', provider_tracker_id: 'fake-9' }, r)).not.toBeNull();
    expect(matchRule({ name: 'EXAMPLE keys', provider_tracker_id: 'other' }, r)).not.toBeNull();
    expect(matchRule({ name: 'EXAMPLE bike', provider_tracker_id: 'other' }, r)).toBeNull();
  });

  it('formats ages', () => {
    expect(formatAge(45 * 60_000)).toBe('45m');
    expect(formatAge(26 * HOUR)).toBe('26h');
    expect(formatAge(74 * HOUR)).toBe('3d 2h');
  });
});

describe('stale', () => {
  it('opens at the threshold, notifies once at notice, and closes on a new fix', async () => {
    const { sink, store, fix, run } = await setup();
    await fix(0);

    await run(23);
    expect(store.conditions).toHaveLength(0);

    await run(24);
    expect(store.conditions).toHaveLength(1);
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]!.priority).toBe('notice');
    expect(sink.sent[0]!.title).toBe('EXAMPLE bike: no new fix in 24h');

    // Polls while it stays open send nothing more (before the reminder is due).
    await run(25);
    await run(30);
    expect(sink.sent).toHaveLength(1);

    await fix(31);
    await run(31);
    expect(store.conditions[0]!.closed_at).toEqual(at(31));
    expect(sink.sent).toHaveLength(2);
    expect(sink.sent[1]).toMatchObject({ priority: 'notice', title: 'EXAMPLE bike: new fix' });
  });

  it('opens for a tracker that has never had a fix, from first sight', async () => {
    const { sink, run } = await setup();
    await run(24);
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]!.body).toContain('No fix since first seen 2026-01-01 00:00 UTC');
    expect(sink.sent[0]!.url).toBeUndefined();
  });

  it('a reminder fires after remindHours at notice, then not again until the next interval', async () => {
    const { sink, run, fix } = await setup();
    await fix(0);
    await run(24); // open
    await run(47.9);
    expect(sink.sent).toHaveLength(1);
    await run(48);
    expect(sink.sent).toHaveLength(2);
    expect(sink.sent[1]).toMatchObject({ priority: 'notice', title: 'EXAMPLE bike: still no new fix (2d)' });
    await run(71);
    expect(sink.sent).toHaveLength(2);
    await run(72);
    expect(sink.sent).toHaveLength(3);
  });

  it('remindHours 0 disables reminders', async () => {
    const { sink, run, fix } = await setup();
    await fix(0);
    const noRemind = rules({ defaults: { remindHours: 0, defaultAccuracyMeters: 150, staleHours: 24, ceilingMeters: 75, anchorFixes: 5, closeFixes: 2, clusterMeters: 150, breakRun: 3, ignoreWeakOwnFixes: true, weakRssi: -88, weakDropDb: 10, weakWindowMinutes: 30, movingSpeed: 1, withOwner: true, withOwnerMeters: 75, withOwnerMinutes: 15, withOwnerSpeed: 5, withOwnerSpeedFactor: 1.5, withOwnerSpeedCap: 45, withOwnerSpeedSeconds: 120, withOwnerHoldMinutes: 5, withOwnerAsk: true, newestOwnMinutes: 30 } });
    await run(24, noRemind);
    await run(200, noRemind);
    expect(sink.sent).toHaveLength(1);
  });

  it('an unlisted tracker raises nothing', async () => {
    const { sink, store, run } = await setup('EXAMPLE unlisted');
    await run(500);
    expect(store.conditions).toHaveLength(0);
    expect(sink.sent).toHaveLength(0);
  });
});

describe('left-zone', () => {
  it('opens at interrupt once, reminds at notice, closes with one notice when a fix lands inside', async () => {
    const { sink, store, fix, run } = await setup();
    await fix(0, 0.01); // ~1.1 km out, accuracy 20 m
    await run(0);
    const left = store.conditions.filter((c) => c.rule === 'left-zone');
    expect(left).toHaveLength(1);
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]).toMatchObject({
      priority: 'interrupt',
      title: 'EXAMPLE bike: last fix outside home',
      url: 'https://www.openstreetmap.org/?mlat=0.010000&mlon=0.000000#map=17/0.010000/0.000000',
    });
    expect(sink.sent[0]!.body).toBe('Rule: left-zone (home). Last fix 2026-01-01 00:00 UTC, 0m ago, accuracy ±20 m.');

    // Another fix still outside: no second interrupt.
    await fix(1, 0.02);
    await run(1);
    expect(sink.sent).toHaveLength(1);

    // The reminder is a notice, never a second interrupt.
    await fix(23, 0.02);
    await run(24);
    expect(sink.sent.filter((s) => s.priority === 'interrupt')).toHaveLength(1);
    expect(sink.sent.at(-1)).toMatchObject({ priority: 'notice', title: 'EXAMPLE bike: last fix still outside home' });

    await fix(25, 0.0005);
    await run(25);
    expect(sink.sent.at(-1)).toMatchObject({ priority: 'notice', title: 'EXAMPLE bike: fix back inside home' });
    expect(store.conditions.find((c) => c.rule === 'left-zone')!.closed_at).toEqual(at(25));
  });

  it('does not open for an imprecise fix within radius + accuracy', async () => {
    const { sink, store, fix, run } = await setup();
    await fix(0, 0.0025, 150);
    await run(0);
    expect(store.conditions).toHaveLength(0);
    expect(sink.sent).toHaveLength(0);
  });

  it('an uncertain fix neither opens nor closes', async () => {
    const { store, fix, run } = await setup();
    await fix(0, 0.01);
    await run(0);
    await fix(1, 0.0025, 150);
    await run(1);
    expect(store.conditions.find((c) => c.rule === 'left-zone')!.closed_at).toBeNull();
  });
});

describe('delivery', () => {
  it('a failed delivery leaves the condition unannounced and retries next poll, once', async () => {
    const { sink, store, fix, run } = await setup();
    await fix(0, 0.01);
    sink.failNext = true;
    await run(0);
    expect(store.conditions[0]!.announced_at).toBeNull();
    await run(1);
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]!.priority).toBe('interrupt');
    await run(2);
    expect(sink.sent).toHaveLength(1);
  });

  it('without a notifier, conditions are still recorded and a close sends nothing', async () => {
    const store = new MemoryTrackerStore();
    const engine = new ConditionEngine(store, null, log);
    const t = await store.upsertTracker({ provider: 'tile', providerTrackerId: 'fake-1', name: 'EXAMPLE bike', kind: null, isReporter: false }, T0);
    await engine.evaluate(await store.listTrackers(), rules(), at(24));
    expect(store.conditions).toHaveLength(1);
    await store.insertFix(t.id, { at: at(25), latitude: 0, longitude: 0, accuracyMeters: 10, reportedBy: null, details: {} }, at(25));
    await engine.evaluate(await store.listTrackers(), rules(), at(25));
    expect(store.conditions[0]!.closed_at).toEqual(at(25));
  });

  it('a tracker dropped from the rules file has its open conditions closed silently', async () => {
    const { sink, store, run } = await setup();
    await run(24);
    expect(sink.sent).toHaveLength(1);
    await run(25, rules({ trackers: [] }));
    expect(store.conditions[0]!.closed_at).toEqual(at(25));
    expect(sink.sent).toHaveLength(1);
  });

  it('never says stolen or safe', () => {
    const tracker = {
      id: 'x', provider: 'tile', provider_tracker_id: 'fake', name: 'EXAMPLE bike', kind: null, is_reporter: false,
      first_seen_at: T0, last_polled_at: T0, missing_since: null, last_fix_id: 'f',
      last_fix_at: T0, last_latitude: 0, last_longitude: 0, last_accuracy_meters: null, last_reported_by: null,
      history_synced_through: null,
    };
    for (const transition of ['open', 'remind', 'close'] as const) {
      for (const rule of ['stale', 'left-zone', 'stranger-ping', 'missing'] as const) {
        const m = message(transition, rule, tracker, { opened_fix_id: 'f', priority: 'notice' }, { now: at(30), zoneName: 'home' });
        expect(`${m.title} ${m.body}`).not.toMatch(/stolen|safe|theft/i);
      }
    }
  });
});

describe('rules file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trackers-rules-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('rejects a tracker entry naming an unknown zone', () => {
    expect(() => parseRules({ trackers: [{ match: { name: 'x' }, zone: 'nowhere' }] })).toThrow(RulesFileError);
    expect(() => parseRules({ trackers: [{ match: {} }] })).toThrow(RulesFileError);
  });

  it('anchorFixes takes a whole number of at least 1, in defaults and in a tracker entry', () => {
    expect(parseRules({}).defaults.anchorFixes).toBe(5);
    expect(parseRules({ defaults: { anchorFixes: 1 } }).defaults.anchorFixes).toBe(1);
    expect(parseRules({ defaults: { anchorFixes: 9 } }).defaults.anchorFixes).toBe(9);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, anchorFixes: 3 }] }).trackers[0]).toMatchObject({ anchorFixes: 3 });
    expect(parseRules({ trackers: [{ match: { name: 'x' } }] }).trackers[0]!.anchorFixes).toBeUndefined();
    for (const bad of [0, -1, -5, 2.5, 0.5, '5', null, true, [5], { n: 5 }, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => parseRules({ defaults: { anchorFixes: bad } })).toThrow(RulesFileError);
      expect(() => parseRules({ trackers: [{ match: { name: 'x' }, anchorFixes: bad }] })).toThrow(RulesFileError);
    }
  });

  it('closeFixes takes a whole number of at least 1, in defaults and in a tracker entry', () => {
    expect(parseRules({}).defaults.closeFixes).toBe(2);
    expect(parseRules({ defaults: { closeFixes: 1 } }).defaults.closeFixes).toBe(1);
    expect(parseRules({ defaults: { closeFixes: 4 } }).defaults.closeFixes).toBe(4);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, closeFixes: 3 }] }).trackers[0]).toMatchObject({ closeFixes: 3 });
    expect(parseRules({ trackers: [{ match: { name: 'x' } }] }).trackers[0]!.closeFixes).toBeUndefined();
    for (const bad of [0, -1, -5, 2.5, 0.5, '2', null, true, [2], { n: 2 }, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => parseRules({ defaults: { closeFixes: bad } })).toThrow(RulesFileError);
      expect(() => parseRules({ trackers: [{ match: { name: 'x' }, closeFixes: bad }] })).toThrow(RulesFileError);
    }
  });

  it('the with-owner settings default, and are set in defaults and in a tracker entry', () => {
    expect(parseRules({}).defaults).toMatchObject({
      withOwner: true,
      withOwnerMeters: 75,
      withOwnerMinutes: 15,
      withOwnerSpeed: 5,
      withOwnerHoldMinutes: 5,
      withOwnerAsk: true,
    });
    const set = {
      withOwner: false,
      withOwnerMeters: 40.5,
      withOwnerMinutes: 10,
      withOwnerSpeed: 2.5,
      withOwnerHoldMinutes: 0,
      withOwnerAsk: false,
    };
    expect(parseRules({ defaults: set }).defaults).toMatchObject(set);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, ...set }] }).trackers[0]).toMatchObject(set);
    const unset = parseRules({ trackers: [{ match: { name: 'x' } }] }).trackers[0]!;
    for (const key of Object.keys(set)) expect(unset).not.toHaveProperty(key);

    const bad: Record<string, unknown[]> = {
      withOwner: [0, 1, 'true', null, []],
      withOwnerMeters: [0, -1, '75', null, true, Number.NaN, Number.POSITIVE_INFINITY],
      withOwnerMinutes: [0, -1, '15', null, true, Number.NaN],
      withOwnerSpeed: [0, -5, '5', null, true, Number.NaN],
      withOwnerHoldMinutes: [-1, -0.5, '5', null, true, Number.NaN],
      withOwnerAsk: [0, 1, 'false', null, []],
    };
    for (const [key, values] of Object.entries(bad)) {
      for (const value of values) {
        expect(() => parseRules({ defaults: { [key]: value } })).toThrow(RulesFileError);
        expect(() => parseRules({ trackers: [{ match: { name: 'x' }, [key]: value }] })).toThrow(RulesFileError);
      }
    }
  });

  it('the with-owner speed settings default when absent, and are set in defaults and in a tracker entry', () => {
    expect(parseRules({}).defaults).toMatchObject({
      withOwnerSpeedFactor: 1.5,
      withOwnerSpeedCap: 45,
      withOwnerSpeedSeconds: 120,
    });
    // A file written before these settings existed gets the defaults.
    expect(parseRules({ defaults: { withOwnerSpeed: 4 } }).defaults).toMatchObject({
      withOwnerSpeed: 4,
      withOwnerSpeedFactor: 1.5,
      withOwnerSpeedCap: 45,
      withOwnerSpeedSeconds: 120,
    });
    const set = { withOwnerSpeedFactor: 2, withOwnerSpeedCap: 30.5, withOwnerSpeedSeconds: 90 };
    expect(parseRules({ defaults: set }).defaults).toMatchObject(set);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, ...set }] }).trackers[0]).toMatchObject(set);
    // 0 turns the speed off: allowed for the factor and the seconds, not the cap.
    const off = { withOwnerSpeedFactor: 0, withOwnerSpeedSeconds: 0 };
    expect(parseRules({ defaults: off }).defaults).toMatchObject(off);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, ...off }] }).trackers[0]).toMatchObject(off);
    const unset = parseRules({ trackers: [{ match: { name: 'x' } }] }).trackers[0]!;
    for (const key of Object.keys(set)) expect(unset).not.toHaveProperty(key);

    const bad: Record<string, unknown[]> = {
      withOwnerSpeedFactor: [-1, -0.5, '1.5', null, true, Number.NaN, Number.POSITIVE_INFINITY],
      withOwnerSpeedCap: [0, -45, '45', null, true, Number.NaN, Number.POSITIVE_INFINITY],
      withOwnerSpeedSeconds: [-1, -120, '120', null, true, Number.NaN, Number.POSITIVE_INFINITY],
    };
    for (const [key, values] of Object.entries(bad)) {
      for (const value of values) {
        expect(() => parseRules({ defaults: { [key]: value } })).toThrow(RulesFileError);
        expect(() => parseRules({ trackers: [{ match: { name: 'x' }, [key]: value }] })).toThrow(RulesFileError);
      }
    }
  });

  it('withOwnerSettings takes the entry’s speed settings, else the defaults', () => {
    const r = parseRules({
      trackers: [{ match: { name: 'x' }, withOwnerSpeedCap: 30 }],
      defaults: { withOwnerSpeedFactor: 2 },
    });
    expect(withOwnerSettings(r.trackers[0]!, r.defaults)).toMatchObject({
      withOwnerSpeedFactor: 2,
      withOwnerSpeedCap: 30,
      withOwnerSpeedSeconds: 120,
    });
    expect(withOwnerSettings(null, r.defaults)).toMatchObject({ withOwnerSpeedCap: 45 });
  });

  it('the weak trailing settings default, and are set in defaults and in a tracker entry', () => {
    expect(parseRules({}).defaults).toMatchObject({
      ignoreWeakOwnFixes: true,
      weakRssi: -88,
      weakDropDb: 10,
      weakWindowMinutes: 30,
      movingSpeed: 1,
    });
    const set = { ignoreWeakOwnFixes: false, weakRssi: -90.5, weakDropDb: 6, weakWindowMinutes: 0.5, movingSpeed: 2.5 };
    expect(parseRules({ defaults: set }).defaults).toMatchObject(set);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, ...set }] }).trackers[0]).toMatchObject(set);
    const bare = parseRules({ trackers: [{ match: { name: 'x' } }] }).trackers[0]!;
    expect(bare.ignoreWeakOwnFixes).toBeUndefined();
    expect(bare.weakRssi).toBeUndefined();
    expect(bare.weakDropDb).toBeUndefined();
    expect(bare.weakWindowMinutes).toBeUndefined();
    expect(bare.movingSpeed).toBeUndefined();
  });

  it('the weak trailing settings reject the wrong sign, zero, non-numbers and non-booleans', () => {
    const notNumbers = ['5', null, true, [5], { n: 5 }, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
    const bad: Record<string, unknown[]> = {
      weakRssi: [0, 1, 88, ...notNumbers],
      weakDropDb: [0, -1, -10, ...notNumbers],
      weakWindowMinutes: [0, -1, -30, ...notNumbers],
      movingSpeed: [0, -1, ...notNumbers],
      ignoreWeakOwnFixes: [0, 1, 'true', null, [true], {}],
    };
    for (const [key, values] of Object.entries(bad)) {
      for (const value of values) {
        expect(() => parseRules({ defaults: { [key]: value } })).toThrow(RulesFileError);
        expect(() => parseRules({ trackers: [{ match: { name: 'x' }, [key]: value }] })).toThrow(RulesFileError);
      }
    }
  });

  it('newestOwnMinutes defaults to 30, is set in defaults and per tracker, and must be above 0', () => {
    expect(parseRules({}).defaults.newestOwnMinutes).toBe(30);
    expect(parseRules({ defaults: { newestOwnMinutes: 45.5 } }).defaults.newestOwnMinutes).toBe(45.5);
    expect(parseRules({ trackers: [{ match: { name: 'x' }, newestOwnMinutes: 10 }] }).trackers[0]).toMatchObject({
      newestOwnMinutes: 10,
    });
    for (const bad of [0, -1, '30', null, true, [30], Number.NaN]) {
      expect(() => parseRules({ defaults: { newestOwnMinutes: bad } })).toThrow(RulesFileError);
      expect(() => parseRules({ trackers: [{ match: { name: 'x' }, newestOwnMinutes: bad }] })).toThrow(RulesFileError);
    }
  });

  it('parses the shipped example', async () => {
    const example = await Bun.file(join(import.meta.dir, '..', 'EXAMPLE_rules.json')).json();
    const r = parseRules(example);
    expect(r.trackers).toHaveLength(5);
    expect(r.defaults).toEqual({
      remindHours: 24,
      defaultAccuracyMeters: 150,
      staleHours: 24,
      ceilingMeters: 75,
      anchorFixes: 5,
      closeFixes: 2,
      clusterMeters: 150,
      breakRun: 3,
      ignoreWeakOwnFixes: true,
      weakRssi: -88,
      weakDropDb: 10,
      weakWindowMinutes: 30,
      movingSpeed: 1,
      withOwner: true,
      withOwnerMeters: 75,
      withOwnerMinutes: 15,
      withOwnerSpeed: 5,
      withOwnerSpeedFactor: 1.5,
      withOwnerSpeedCap: 45,
      withOwnerSpeedSeconds: 120,
      withOwnerHoldMinutes: 5,
      withOwnerAsk: true,
      newestOwnMinutes: 30,
    });
    expect(r.trackers[1]).toMatchObject({ ceilingMeters: 40 });
    expect(r.trackers[2]).toMatchObject({ ceilingMeters: 200 });
    expect(r.trackers[3]).toMatchObject({ strangerPing: false });
    expect(r.trackers[4]).toMatchObject({ missing: true });
  });

  it('ceilingMeters defaults to 75 and is set in defaults or per tracker; jitterMeters is its old name', () => {
    expect(parseRules({}).defaults.ceilingMeters).toBe(75);
    expect(parseRules({ defaults: { ceilingMeters: 120 } }).defaults.ceilingMeters).toBe(120);
    // The old name in defaults still sets the ceiling; the new name wins when both are there.
    expect(parseRules({ defaults: { jitterMeters: 200 } }).defaults.ceilingMeters).toBe(200);
    expect(parseRules({ defaults: { jitterMeters: 200, ceilingMeters: 90 } }).defaults.ceilingMeters).toBe(90);
    expect(parseRules({ defaults: { jitterMeters: 200 } }).defaults).not.toHaveProperty('jitterMeters');
    const r = parseRules({
      trackers: [
        { match: { name: 'a' }, ceilingMeters: 150 },
        { match: { name: 'b' }, jitterMeters: 200 },
        { match: { name: 'c' }, jitterMeters: 200, ceilingMeters: 60 },
        { match: { name: 'd' } },
      ],
      defaults: { ceilingMeters: 80 },
    });
    expect(r.trackers.map((t) => ceilingFor(t, r.defaults))).toEqual([150, 200, 60, 80]);
    // An entry's old name wins over the defaults' new name: the entry is more specific.
    expect(ceilingFor({ jitterMeters: 40 }, { ceilingMeters: 300 })).toBe(40);
    expect(ceilingFor(null, { ceilingMeters: 75 })).toBe(75);
    for (const value of [0, -1, '75', null, true, Number.NaN]) {
      expect(() => parseRules({ defaults: { ceilingMeters: value } })).toThrow(RulesFileError);
      expect(() => parseRules({ trackers: [{ match: { name: 'x' }, ceilingMeters: value }] })).toThrow(RulesFileError);
    }
    // jitterMeters is validated as it always was, so an existing file still parses.
    expect(parseRules({ trackers: [{ match: { name: 'x' }, jitterMeters: 0 }] }).trackers[0]!.jitterMeters).toBe(0);
    expect(() => parseRules({ trackers: [{ match: { name: 'x' }, jitterMeters: -1 }] })).toThrow(RulesFileError);
  });

  it('reloads on mtime change, keeps the last good rules on a bad file, and reports once', async () => {
    const path = join(dir, 'rules.json');
    const invalid: string[] = [];
    const file = new RulesFile(path, log, (m) => {
      invalid.push(m);
    });

    writeFileSync(path, JSON.stringify({ trackers: [{ match: { name: 'a' }, staleHours: 24 }] }));
    utimesSync(path, 1000, 1000);
    expect((await file.current())!.trackers[0]!.staleHours).toBe(24);

    writeFileSync(path, JSON.stringify({ trackers: [{ match: { name: 'a' }, staleHours: 6 }] }));
    utimesSync(path, 2000, 2000);
    expect((await file.current())!.trackers[0]!.staleHours).toBe(6);

    writeFileSync(path, '{ not json');
    utimesSync(path, 3000, 3000);
    expect((await file.current())!.trackers[0]!.staleHours).toBe(6);
    expect((await file.current())!.trackers[0]!.staleHours).toBe(6);
    expect(invalid).toHaveLength(1);
  });

  it('a missing file yields no rules, without throwing', async () => {
    const file = new RulesFile(join(dir, 'absent.json'), log);
    expect(await file.current()).toBeNull();
  });
});
