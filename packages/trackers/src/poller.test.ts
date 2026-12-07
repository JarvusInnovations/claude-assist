import { describe, expect, it } from 'bun:test';
import type { FastifyBaseLogger } from 'fastify';
import type { NotifyInput } from '@jarvus/claude-assist-core';
import { ConditionEngine } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { TrackerPoller } from './poller.js';
import { parseRules, type RulesSource } from './rules-file.js';
import { TrackerProviderError, type ProviderTracker, type Rules, type TrackerProvider } from './types.js';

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

function tracker(id: string, fixHours: number | null, over: Partial<ProviderTracker> = {}): ProviderTracker {
  return {
    providerTrackerId: id,
    name: `EXAMPLE ${id}`,
    kind: 'TILE',
    isReporter: false,
    lastFix:
      fixHours === null
        ? null
        : {
            at: at(fixHours),
            latitude: 0,
            longitude: 0,
            accuracyMeters: 20,
            reportedBy: `fake-reporter-${id}`,
            details: { owned: true },
          },
    ...over,
  };
}

/** A provider whose next answer the test sets. */
class ScriptedProvider implements TrackerProvider {
  readonly id = 'tile';
  next: ProviderTracker[] | Error = [];
  async listTrackers(): Promise<ProviderTracker[]> {
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

class CountingRules implements RulesSource {
  reads = 0;
  constructor(private rules: Rules) {}
  async current(): Promise<Rules> {
    this.reads++;
    return this.rules;
  }
}

function setup() {
  const store = new MemoryTrackerStore();
  const provider = new ScriptedProvider();
  const sent: NotifyInput[] = [];
  const engine = new ConditionEngine(store, { send: async (i) => void sent.push(i) }, log);
  let evaluations = 0;
  const evaluate = engine.evaluate.bind(engine);
  engine.evaluate = async (...args) => {
    evaluations++;
    return evaluate(...args);
  };
  const rules = new CountingRules(
    parseRules({ trackers: [{ match: { id: 'a' }, staleHours: 1 }, { match: { id: 'b' }, staleHours: 1 }] })
  );
  let beats = 0;
  const poller = new TrackerPoller([provider], store, engine, rules, async () => void beats++, log);
  return {
    store,
    provider,
    poller,
    sent,
    rules,
    beats: () => beats,
    evaluations: () => evaluations,
  };
}

describe('TrackerPoller', () => {
  it('a new fix inserts one row; the same fix again inserts nothing', async () => {
    const { store, provider, poller } = setup();
    provider.next = [tracker('a', 0)];

    const first = await poller.pollOnce(at(0));
    expect(first).toMatchObject({ ok: true, trackers: 1, newFixes: 1 });
    expect(store.fixes).toHaveLength(1);

    const again = await poller.pollOnce(at(0.1));
    expect(again).toMatchObject({ ok: true, newFixes: 0 });
    expect(store.fixes).toHaveLength(1);
    expect(store.trackers[0]!.last_polled_at).toEqual(at(0.1));

    provider.next = [tracker('a', 0.5)];
    await poller.pollOnce(at(0.6));
    expect(store.fixes).toHaveLength(2);
    expect(store.trackers[0]!.last_fix_at).toEqual(at(0.5));
  });

  it('stores the vendor fix time, not the poll time, with the reporter and details', async () => {
    const { store, provider, poller } = setup();
    provider.next = [tracker('a', -3)];
    await poller.pollOnce(at(0));
    expect(store.fixes[0]!.fix_at).toEqual(at(-3));
    expect(store.fixes[0]!.observed_at).toEqual(at(0));
    expect(store.fixes[0]!.reported_by).toBe('fake-reporter-a');
    expect(store.fixes[0]!.details).toEqual({ owned: true });
    expect(store.trackers[0]!.last_reported_by).toBe('fake-reporter-a');
  });

  it('a tracker with no state is stored without a fix', async () => {
    const { store, provider, poller } = setup();
    provider.next = [tracker('a', null)];
    await poller.pollOnce(at(0));
    expect(store.trackers).toHaveLength(1);
    expect(store.fixes).toHaveLength(0);
  });

  it('a successful poll evaluates the rules and beats once', async () => {
    const { provider, poller, beats, evaluations } = setup();
    provider.next = [tracker('a', 0)];
    await poller.pollOnce(at(0));
    expect(evaluations()).toBe(1);
    expect(beats()).toBe(1);
  });

  for (const kind of ['unauthenticated', 'unavailable', 'contract'] as const) {
    it(`a failed poll (${kind}) writes nothing, evaluates no rule and does not beat`, async () => {
      const { store, provider, poller, beats, evaluations, rules, sent } = setup();
      // A first good poll leaves a tracker that would be stale by hour 5.
      provider.next = [tracker('a', 0)];
      await poller.pollOnce(at(0));
      const fixesBefore = store.fixes.length;
      const polledBefore = store.trackers[0]!.last_polled_at;
      const readsBefore = rules.reads;

      provider.next = new TrackerProviderError(kind, 'boom');
      const result = await poller.pollOnce(at(5));

      expect(result).toEqual({ ok: false, provider: 'tile', kind, error: 'boom' });
      expect(store.fixes).toHaveLength(fixesBefore);
      expect(store.trackers[0]!.last_polled_at).toEqual(polledBefore);
      expect(store.trackers[0]!.missing_since).toBeNull();
      expect(evaluations()).toBe(1);
      expect(rules.reads).toBe(readsBefore);
      expect(store.conditions).toHaveLength(0);
      expect(sent).toHaveLength(0);
      expect(beats()).toBe(1);
    });
  }

  it('a tracker the vendor stops listing is kept, marked missing, and cleared when it returns', async () => {
    const { store, provider, poller } = setup();
    provider.next = [tracker('a', 0), tracker('b', 0)];
    await poller.pollOnce(at(0));

    provider.next = [tracker('a', 0)];
    const result = await poller.pollOnce(at(0.5));
    expect(result).toMatchObject({ ok: true, missing: 1 });
    const b = store.trackers.find((t) => t.provider_tracker_id === 'b')!;
    expect(b.missing_since).toEqual(at(0.5));

    provider.next = [tracker('a', 0), tracker('b', 0)];
    await poller.pollOnce(at(0.6));
    expect(store.trackers.find((t) => t.provider_tracker_id === 'b')!.missing_since).toBeNull();
  });

  it('a missing tracker is treated as returning no state: it goes stale', async () => {
    const { store, provider, poller, sent } = setup();
    provider.next = [tracker('a', 0), tracker('b', 0)];
    await poller.pollOnce(at(0));
    provider.next = [tracker('a', 0.9)];
    await poller.pollOnce(at(1.5));
    const stale = store.conditions.filter((c) => c.rule === 'stale');
    expect(stale).toHaveLength(1);
    expect(stale[0]!.tracker_id).toBe(store.trackers.find((t) => t.provider_tracker_id === 'b')!.id);
    expect(sent).toHaveLength(1);
  });

  it('with no rules source it polls and stores and raises nothing', async () => {
    const store = new MemoryTrackerStore();
    const provider = new ScriptedProvider();
    provider.next = [tracker('a', 0)];
    const engine = new ConditionEngine(store, { send: async () => {} }, log);
    let beats = 0;
    const poller = new TrackerPoller([provider], store, engine, null, async () => void beats++, log);
    const result = await poller.pollOnce(at(100));
    expect(result).toMatchObject({ ok: true, rules: null });
    expect(store.fixes).toHaveLength(1);
    expect(store.conditions).toHaveLength(0);
    expect(beats).toBe(1);
  });
});
