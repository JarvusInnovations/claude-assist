import { describe, expect, it } from 'bun:test';
import Fastify from 'fastify';
import { ConditionEngine } from './conditions.js';
import { MemoryTrackerStore } from './memory-store.js';
import { TrackerPoller } from './poller.js';
import { registerTrackerRoutes } from './routes.js';
import { classifyReporter } from './reporters.js';
import { at, silentLog } from './test-helpers.js';
import type { ProviderTracker, TrackerProvider } from './types.js';

class ScriptedProvider implements TrackerProvider {
  readonly id = 'tile';
  next: ProviderTracker[] = [];
  async listTrackers(): Promise<ProviderTracker[]> {
    return this.next;
  }
}

const fixAt = (hours: number, reportedBy: string | null) => ({
  at: at(hours),
  latitude: 0,
  longitude: 0,
  accuracyMeters: 20,
  reportedBy,
  details: {},
});

function setup() {
  const store = new MemoryTrackerStore();
  const provider = new ScriptedProvider();
  const engine = new ConditionEngine(store, null, silentLog);
  const poller = new TrackerPoller([provider], store, engine, null, async () => {}, silentLog);
  return { store, provider, poller };
}

describe('own reporters', () => {
  it('classifies by the learned set: own, other, unknown', () => {
    const own = new Set(['fake-phone']);
    expect(classifyReporter('fake-phone', own)).toBe('own');
    expect(classifyReporter('fake-stranger', own)).toBe('other');
    expect(classifyReporter(null, own)).toBe('unknown');
    expect(classifyReporter('fake-phone', undefined)).toBe('other');
  });

  it('a reporting device teaches its reporter id; a tag never does', async () => {
    const { store, provider, poller } = setup();
    provider.next = [
      { providerTrackerId: 'phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true, lastFix: fixAt(1, 'fake-phone') },
      { providerTrackerId: 'bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false, lastFix: fixAt(1, 'fake-stranger') },
    ];
    await poller.pollOnce(at(1));
    expect((await store.listOwnReporters()).map((r) => r.reporter_id)).toEqual(['fake-phone']);
    const phone = store.trackers.find((t) => t.provider_tracker_id === 'phone')!;
    expect(phone.is_reporter).toBe(true);
    expect(store.ownReporters[0]).toMatchObject({ provider: 'tile', tracker_id: phone.id, first_seen_at: at(1) });

    // Seeing it again keeps the first sighting.
    provider.next[0]!.lastFix = fixAt(2, 'fake-phone');
    await poller.pollOnce(at(2));
    expect(store.ownReporters).toHaveLength(1);
    expect(store.ownReporters[0]!.first_seen_at).toEqual(at(1));
  });

  it('a fix stored before its reporter was learned reads as own afterwards; no reporter reads unknown', async () => {
    const { store, provider, poller } = setup();
    // A tag's fixes arrive first, one from the (not yet known) owner's phone, one with no reporter.
    provider.next = [{ providerTrackerId: 'bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false, lastFix: fixAt(1, 'fake-phone') }];
    await poller.pollOnce(at(1));
    provider.next = [{ providerTrackerId: 'bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false, lastFix: fixAt(2, null) }];
    await poller.pollOnce(at(2));
    const bag = store.trackers[0]!;

    const app = Fastify();
    await app.register(registerTrackerRoutes, { store, now: () => at(3) });
    const before = (await app.inject({ url: `/trackers/${bag.id}/fixes` })).json();
    expect(before.fixes.map((f: { reporter_class: string }) => f.reporter_class)).toEqual(['unknown', 'other']);

    // Now the phone reports its own fix with that id.
    provider.next = [
      { providerTrackerId: 'bag', name: 'EXAMPLE bag', kind: 'TILE', isReporter: false, lastFix: fixAt(2, null) },
      { providerTrackerId: 'phone', name: 'EXAMPLE phone', kind: 'PHONE', isReporter: true, lastFix: fixAt(3, 'fake-phone') },
    ];
    await poller.pollOnce(at(3));
    const after = (await app.inject({ url: `/trackers/${bag.id}/fixes` })).json();
    expect(after.fixes.map((f: { reporter_class: string }) => f.reporter_class)).toEqual(['unknown', 'own']);

    const list = (await app.inject({ url: '/trackers' })).json();
    const phone = list.trackers.find((t: { name: string }) => t.name === 'EXAMPLE phone');
    expect(phone).toMatchObject({ is_reporter: true, watched: false, last_fix: { reporter_class: 'own' } });
    expect(list.trackers.find((t: { name: string }) => t.name === 'EXAMPLE bag').last_fix.reporter_class).toBe('unknown');
    await app.close();
  });
});
