/**
 * Filling gaps from vendor history: the store's side and the task. Every id,
 * name and coordinate is invented.
 */

import { describe, expect, it } from 'bun:test';
import type { FastifyBaseLogger } from 'fastify';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine } from './conditions.js';
import { HISTORY_BACKFILL_MS, HISTORY_OVERLAP_MS, TrackerHistory } from './history.js';
import { MemoryTrackerStore } from './memory-store.js';
import { TrackerPoller } from './poller.js';
import { parseRules, type RulesSource } from './rules-file.js';
import { at, HOUR, north, silentLog } from './test-helpers.js';
import {
  TrackerProviderError,
  type ProviderFix,
  type ProviderTracker,
  type Rules,
  type TrackerProvider,
} from './types.js';

const STRANGER = 'fake-stranger-phone';

const fix = (hours: number, meters = 0, reportedBy: string | null = null): ProviderFix => ({
  at: at(hours),
  latitude: north(meters),
  longitude: 0,
  accuracyMeters: 30,
  reportedBy,
  details: reportedBy ? { owned: true } : {},
});

/** A provider whose history answers the test scripts, per vendor tracker id. */
class HistoryProvider implements TrackerProvider {
  readonly id = 'tile';
  calls: Array<{ id: string; from: Date; to: Date }> = [];
  answers = new Map<string, ProviderFix[] | Error>();
  listed: ProviderTracker[] = [];
  async listTrackers(): Promise<ProviderTracker[]> {
    return this.listed;
  }
  async listHistory(id: string, from: Date, to: Date): Promise<ProviderFix[]> {
    this.calls.push({ id, from, to });
    const answer = this.answers.get(id) ?? [];
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

const staticRules = (rules: Rules): RulesSource => ({ current: async () => rules });

async function setup(opts: { rules?: Rules | null } = {}) {
  const store = new MemoryTrackerStore();
  const provider = new HistoryProvider();
  const add = (id: string) =>
    store.upsertTracker({ provider: 'tile', providerTrackerId: id, name: `EXAMPLE ${id}`, kind: 'TILE', isReporter: false }, at(0));
  const bag = await add('bag');
  const bike = await add('bike');
  const keys = await add('keys'); // not watched
  const rules =
    opts.rules === undefined
      ? parseRules({
          zones: { home: { latitude: 0, longitude: 0, radiusMeters: 100 } },
          trackers: [
            { match: { id: 'bag' }, staleHours: 1, zone: 'home' },
            { match: { id: 'bike' }, staleHours: 1, missing: true },
          ],
        })
      : opts.rules;
  let beats = 0;
  const warnings: string[] = [];
  const errors: string[] = [];
  const log = {
    ...silentLog,
    warn: (_obj: unknown, msg: string) => void warnings.push(msg),
    error: (_obj: unknown, msg: string) => void errors.push(msg),
  } as unknown as FastifyBaseLogger;
  const history = new TrackerHistory([provider], store, rules ? staticRules(rules) : null, async () => void beats++, log);
  return { store, provider, bag, bike, keys, rules, history, beats: () => beats, warnings, errors };
}

describe('store: recordHistory', () => {
  it('stores history fixes as source history with no reporter and empty details, and sets the cursor', async () => {
    const { store, bag } = await setup();
    const n = await store.recordHistory(bag.id, [fix(2, 0, 'ignored'), fix(1)], at(5), at(5));
    expect(n).toBe(2);
    const rows = await store.listFixes(bag.id, { limit: 10 });
    expect(rows.map((r) => [r.fix_at, r.source, r.reported_by, r.details])).toEqual([
      [at(2), 'history', null, {}],
      [at(1), 'history', null, {}],
    ]);
    expect((await store.getTracker(bag.id))!.history_synced_through).toEqual(at(5));
  });

  it('keeps a fix the poll stored as it is, with its reporter and source poll', async () => {
    const { store, bag } = await setup();
    await store.insertFix(bag.id, fix(3, 0, STRANGER), at(3));
    expect(await store.recordHistory(bag.id, [fix(3, 900), fix(4)], at(5), at(5))).toBe(1);
    const polled = store.fixes.find((f) => f.fix_at.getTime() === at(3).getTime())!;
    expect(polled).toMatchObject({ source: 'poll', reported_by: STRANGER, latitude: 0, details: { owned: true } });
  });

  it('an older history fix does not change the newest fix; a newer one does', async () => {
    const { store, bag } = await setup();
    const polled = (await store.insertFix(bag.id, fix(10, 0, STRANGER), at(10)))!;
    await store.recordHistory(bag.id, [fix(5, 300), fix(9, 300)], at(11), at(11));
    let t = (await store.getTracker(bag.id))!;
    expect(t.last_fix_id).toBe(polled.id);
    expect(t.last_reported_by).toBe(STRANGER);

    await store.recordHistory(bag.id, [fix(12, 300), fix(11, 200)], at(13), at(13));
    t = (await store.getTracker(bag.id))!;
    expect(t.last_fix_at).toEqual(at(12));
    expect(t.last_latitude).toBeCloseTo(north(300), 9);
    expect(t.last_reported_by).toBeNull();
  });
});

describe('the history task', () => {
  it('asks watched trackers only, a missing one included, and never an unwatched one', async () => {
    const { store, provider, history } = await setup();
    await store.markMissing('tile', ['bag', 'keys'], at(1)); // the vendor stopped listing the bike
    await history.runOnce(at(100));
    expect(provider.calls.map((c) => c.id).sort()).toEqual(['bag', 'bike']);
  });

  it('asks the last 30 days on the first run, then from an hour before the cursor', async () => {
    const { store, provider, history, bag } = await setup();
    const first = at(1000);
    await history.runOnce(first);
    const bagCall = () => provider.calls.filter((c) => c.id === 'bag').at(-1)!;
    expect(bagCall().from).toEqual(new Date(first.getTime() - HISTORY_BACKFILL_MS));
    expect(bagCall().from).toEqual(new Date(first.getTime() - 30 * 24 * HOUR));
    expect(bagCall().to).toEqual(first);
    expect((await store.getTracker(bag.id))!.history_synced_through).toEqual(first);

    const second = at(1006);
    await history.runOnce(second);
    expect(bagCall().from).toEqual(new Date(first.getTime() - HISTORY_OVERLAP_MS));
    expect(bagCall().from).toEqual(at(999));
    expect(bagCall().to).toEqual(second);
  });

  it('stores the new fixes; a fix the poll stored keeps its reporter and source poll', async () => {
    const { store, provider, history, bag } = await setup();
    await store.insertFix(bag.id, fix(5, 0, STRANGER), at(5));
    provider.answers.set('bag', [fix(4, 10), fix(5, 900), fix(6, 20)]);
    const result = (await history.runOnce(at(10)))!;
    expect(result).toMatchObject({ asked: 2, synced: 2, newFixes: 2, failed: [] });
    const rows = await store.listFixes(bag.id, { limit: 10 });
    expect(rows.map((r) => [r.fix_at, r.source, r.reported_by])).toEqual([
      [at(6), 'history', null],
      [at(5), 'poll', STRANGER],
      [at(4), 'history', null],
    ]);
  });

  it('a failed tracker leaves its cursor alone and the others advance; no heartbeat that run', async () => {
    const { store, provider, history, bag, bike, beats, errors } = await setup();
    await history.runOnce(at(10));
    expect(beats()).toBe(1);

    provider.answers.set('bag', new TrackerProviderError('contract', 'GET tiles/location/history/:id: HTTP 418'));
    provider.answers.set('bike', [fix(15)]);
    const result = (await history.runOnce(at(20)))!;
    expect(result.synced).toBe(1);
    expect(result.failed).toEqual([
      { trackerId: bag.id, provider: 'tile', kind: 'contract', error: 'GET tiles/location/history/:id: HTTP 418' },
    ]);
    expect((await store.getTracker(bag.id))!.history_synced_through).toEqual(at(10));
    expect((await store.getTracker(bike.id))!.history_synced_through).toEqual(at(20));
    expect(store.fixes.filter((f) => f.tracker_id === bike.id)).toHaveLength(1);
    expect(beats()).toBe(1);
    expect(errors).toHaveLength(1);
  });

  it('an account without the feature is logged once per run, not once per tracker', async () => {
    const { provider, history, warnings, errors, beats } = await setup();
    const lacking = new TrackerProviderError('unavailable', 'location history is not available to this account (HTTP 403)');
    provider.answers.set('bag', lacking);
    provider.answers.set('bike', lacking);
    await history.runOnce(at(10));
    expect(warnings).toHaveLength(1);
    expect(errors).toHaveLength(0);
    expect(beats()).toBe(0);
  });

  it('with no rules file nothing is watched and nothing is asked', async () => {
    const { provider, history } = await setup({ rules: null });
    await history.runOnce(at(10));
    expect(provider.calls).toHaveLength(0);
  });

  it('skips a provider without listHistory', async () => {
    const store = new MemoryTrackerStore();
    await store.upsertTracker({ provider: 'tile', providerTrackerId: 'bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false }, at(0));
    const plain: TrackerProvider = { id: 'tile', listTrackers: async () => [] };
    const history = new TrackerHistory([plain], store, staticRules(parseRules({ trackers: [{ match: { id: 'bag' } }] })), async () => {}, silentLog);
    expect(history.available).toBe(false);
    expect(await history.runOnce(at(10))).toMatchObject({ asked: 0 });
  });
});

describe('history raises nothing', () => {
  it('evaluates no rule and sends no notification, even with fixes that would raise every rule', async () => {
    const { store, provider, history, rules } = await setup();
    const sent: NotifyInput[] = [];
    // stale (newest fix long ago), left-zone (5 km out), missing (a new fix):
    // the history task stores them and raises none.
    provider.answers.set('bag', [fix(1, 5000)]);
    provider.answers.set('bike', [fix(2, 5000)]);
    await history.runOnce(at(500));
    expect(store.fixes).toHaveLength(2);
    expect(store.conditions).toHaveLength(0);
    expect(sent).toHaveLength(0);

    // The next poll evaluates the rules as usual, on the newest fix history set.
    const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, silentLog);
    const poller = new TrackerPoller([provider], store, engine, staticRules(rules!), async () => {}, silentLog);
    provider.listed = [
      { providerTrackerId: 'bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false, lastFix: null },
      { providerTrackerId: 'bike', name: 'EXAMPLE bike', kind: 'TILE', isReporter: false, lastFix: null },
    ];
    await poller.pollOnce(at(501));
    expect(store.conditions.map((c) => c.rule).sort()).toEqual(['left-zone', 'missing', 'stale']);
  });
});
