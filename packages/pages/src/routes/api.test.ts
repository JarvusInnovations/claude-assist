import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { NotifyDispatcher, NotifyInput, NotifyResult } from '@jarvus/claude-assist-core';
import { MemoryPagesStore } from '../memory-store.js';
import { registerPagesApiRoutes, formatResponseNotifyBody } from './api.js';

/** Recording fake dispatcher, mirroring the briefing module's test pattern. */
function fakeNotify(): { dispatcher: NotifyDispatcher; sent: NotifyInput[] } {
  const sent: NotifyInput[] = [];
  let id = 0;
  const dispatcher: NotifyDispatcher = {
    async notify(input: NotifyInput): Promise<NotifyResult> {
      sent.push(input);
      return { id: ++id, priority: input.priority, deliveredVia: ['pushover'], status: 'sent' };
    },
  };
  return { dispatcher, sent };
}

describe('pages API routes', () => {
  let fastify: FastifyInstance;
  let store: MemoryPagesStore;
  let notify: ReturnType<typeof fakeNotify>;

  beforeEach(async () => {
    fastify = Fastify({ logger: false });
    store = new MemoryPagesStore();
    notify = fakeNotify();
    fastify.decorate('notify', notify.dispatcher);
    await fastify.register(registerPagesApiRoutes, { store });
    await fastify.ready();
  });

  afterEach(async () => {
    await fastify.close();
  });

  describe('POST /pages (publish)', () => {
    it('publishes a new slug and returns a stable URL', async () => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'my-page', title: 'My Page', html: '<html>hi</html>' },
      });

      expect(response.statusCode).toBe(201);
      const json = response.json();
      expect(json).toMatchObject({ slug: 'my-page', title: 'My Page', created: true });
      expect(json.url).toContain('/pages/my-page');
    });

    it('republishing the same slug creates a new version, not a new page', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'my-page', title: 'My Page', html: '<html>v1</html>' },
      });
      const republish = await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'my-page', title: 'My Page v2', html: '<html>v2</html>' },
      });

      expect(republish.statusCode).toBe(200); // not 201 - not newly created
      expect(republish.json()).toMatchObject({ slug: 'my-page', created: false });

      const current = await store.getCurrent('my-page');
      expect(current?.html).toBe('<html>v2</html>');
    });

    it.each([
      ['missing slug', { title: 't', html: '<h/>' }],
      ['invalid slug', { slug: 'Not Valid!', title: 't', html: '<h/>' }],
      ['missing title', { slug: 'x', html: '<h/>' }],
      ['missing html', { slug: 'x', title: 't' }],
      ['empty html', { slug: 'x', title: 't', html: '' }],
    ])('rejects %s with 400', async (_label, payload) => {
      const response = await fastify.inject({ method: 'POST', url: '/pages', payload });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('GET /pages (JSON index)', () => {
    it('lists active pages with urls and excludes archived ones by default', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'active-page', title: 'Active', html: '<html/>' },
      });
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'gone-page', title: 'Gone', html: '<html/>' },
      });
      await fastify.inject({ method: 'POST', url: '/pages/gone-page/archive' });

      const response = await fastify.inject({ method: 'GET', url: '/pages' });
      expect(response.statusCode).toBe(200);
      const json = response.json();
      expect(json.count).toBe(1);
      expect(json.pages[0]).toMatchObject({ slug: 'active-page', title: 'Active' });
      expect(json.pages[0].url).toContain('/pages/active-page');
    });

    it('includes aggregate status counts on each item', async () => {
      // publish twice → 2 versions; add 2 responses, mark 1 processed → 1 unprocessed
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P v1', html: '<html/>' },
      });
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P v2', html: '<html/>' },
      });
      await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 1 } } });
      const r2 = await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses',
        payload: { payload: { n: 2 } },
      });
      await fastify.inject({
        method: 'POST',
        url: `/pages/p/responses/${r2.json().id}/processed`,
        payload: { processed_by: 'test' },
      });

      const json = (await fastify.inject({ method: 'GET', url: '/pages' })).json();
      expect(json.pages[0]).toMatchObject({
        slug: 'p',
        title: 'P v2',
        version_count: 2,
        response_count: 2,
        unprocessed_count: 1,
        archived_at: null,
      });
    });

    it('archived=include returns active + archived; archived=only returns just archived', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'active-page', title: 'Active', html: '<html/>' },
      });
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'gone-page', title: 'Gone', html: '<html/>' },
      });
      await fastify.inject({ method: 'POST', url: '/pages/gone-page/archive' });

      const included = (
        await fastify.inject({ method: 'GET', url: '/pages?archived=include' })
      ).json();
      expect(included.count).toBe(2);
      expect(included.pages.map((p: { slug: string }) => p.slug).sort()).toEqual([
        'active-page',
        'gone-page',
      ]);

      const only = (await fastify.inject({ method: 'GET', url: '/pages?archived=only' })).json();
      expect(only.count).toBe(1);
      expect(only.pages[0].slug).toBe('gone-page');
      expect(only.pages[0].archived_at).toBeTruthy();
    });

    it('rejects an invalid archived value with 400', async () => {
      const response = await fastify.inject({ method: 'GET', url: '/pages?archived=nope' });
      expect(response.statusCode).toBe(400);
    });

    it('reports notify_responses on every item, defaulting to true', async () => {
      await fastify.inject({ method: 'POST', url: '/pages', payload: { slug: 'loud', title: 'Loud', html: '<html/>' } });
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'quiet', title: 'Quiet', html: '<html/>', notify_responses: false },
      });

      const json = (await fastify.inject({ method: 'GET', url: '/pages' })).json();
      const bySlug = Object.fromEntries(json.pages.map((p: { slug: string }) => [p.slug, p]));
      expect(bySlug.loud.notify_responses).toBe(true);
      expect(bySlug.quiet.notify_responses).toBe(false);
    });
  });

  describe('POST /pages/:slug/responses', () => {
    it('appends a response and dispatches a notice-priority notify', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'A decision page', html: '<html/>' },
      });

      const response = await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses',
        payload: { payload: { choice: 'approve' }, anchor: '#row-3', note: 'looks good' },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ payload: { choice: 'approve' }, anchor: '#row-3' });

      expect(notify.sent).toHaveLength(1);
      expect(notify.sent[0]).toMatchObject({
        priority: 'notice',
        title: 'A decision page',
        body: 'looks good',
      });
      expect(notify.sent[0]!.url).toContain('/pages/p');
    });

    it('dispatches at digest priority when the page opted in', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P', html: '<html/>', digest_optin: true },
      });
      await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses',
        payload: { payload: {} },
      });

      expect(notify.sent[0]!.priority).toBe('digest');
    });

    describe('quiet pages (notify_responses: false)', () => {
      const publish = (body: Record<string, unknown>) =>
        fastify.inject({ method: 'POST', url: '/pages', payload: { slug: 'q', title: 'Q', html: '<html/>', ...body } });
      const respond = () => fastify.inject({ method: 'POST', url: '/pages/q/responses', payload: { payload: { n: 1 } } });

      it('appends the response and dispatches no notification', async () => {
        await publish({ notify_responses: false });
        const response = await respond();

        expect(response.statusCode).toBe(201);
        expect(notify.sent).toHaveLength(0);
        const queue = (await fastify.inject({ method: 'GET', url: '/pages/q/responses?unprocessed=true' })).json();
        expect(queue.responses).toHaveLength(1);
      });

      it('stays silent even when the page is also digest-opted', async () => {
        await publish({ notify_responses: false, digest_optin: true });
        await respond();
        expect(notify.sent).toHaveLength(0);
      });

      it('stays quiet across a republish that omits the field, and notifies again once set true', async () => {
        await publish({ notify_responses: false });
        await publish({});
        await respond();
        expect(notify.sent).toHaveLength(0);

        await publish({ notify_responses: true });
        await respond();
        expect(notify.sent).toHaveLength(1);
        expect(notify.sent[0]!.priority).toBe('notice');
      });

      it('rejects a non-boolean notify_responses', async () => {
        const response = await publish({ notify_responses: 'no' });
        expect(response.statusCode).toBe(400);
      });
    });

    it('404s for an unpublished slug', async () => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/pages/missing/responses',
        payload: { payload: {} },
      });
      expect(response.statusCode).toBe(404);
      expect(notify.sent).toHaveLength(0);
    });

    it('rejects a body without payload', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P', html: '<html/>' },
      });
      const response = await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses',
        payload: { anchor: '#x' },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('GET /pages/:slug/responses', () => {
    beforeEach(async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P', html: '<html/>' },
      });
    });

    it('lists responses oldest-first', async () => {
      await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 1 } } });
      await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 2 } } });

      const response = await fastify.inject({ method: 'GET', url: '/pages/p/responses' });
      expect(response.statusCode).toBe(200);
      const json = response.json();
      expect(json.count).toBe(2);
      expect(json.responses.map((r: { payload: { n: number } }) => r.payload.n)).toEqual([1, 2]);
    });

    it('filters by unprocessed=true after marking one processed', async () => {
      const first = await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses',
        payload: { payload: { n: 1 } },
      });
      await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 2 } } });

      const firstId = first.json().id;
      await fastify.inject({
        method: 'POST',
        url: `/pages/p/responses/${firstId}/processed`,
        payload: { processed_by: 'session-xyz' },
      });

      const response = await fastify.inject({ method: 'GET', url: '/pages/p/responses?unprocessed=true' });
      const json = response.json();
      expect(json.count).toBe(1);
      expect(json.responses[0].payload).toEqual({ n: 2 });
    });

    it('404s for an unknown slug', async () => {
      const response = await fastify.inject({ method: 'GET', url: '/pages/missing/responses' });
      expect(response.statusCode).toBe(404);
    });

    describe('?latest=1', () => {
      it('returns an empty list when there are no responses', async () => {
        const response = await fastify.inject({ method: 'GET', url: '/pages/p/responses?latest=1' });
        expect(response.statusCode).toBe(200);
        const json = response.json();
        expect(json.count).toBe(0);
        expect(json.responses).toEqual([]);
      });

      it('returns the single response when there is exactly one', async () => {
        await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 1 } } });

        const response = await fastify.inject({ method: 'GET', url: '/pages/p/responses?latest=1' });
        const json = response.json();
        expect(json.count).toBe(1);
        expect(json.responses[0].payload).toEqual({ n: 1 });
      });

      it('returns only the newest of several responses', async () => {
        const r1 = await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 1 } } });
        const r2 = await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 2 } } });
        const r3 = await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 3 } } });
        // Requests inserted back-to-back can land in the same millisecond;
        // force a deterministic order like the store-level `since` test does.
        store.responses.find((r) => r.id === r1.json().id)!.createdAt = new Date(2020, 0, 1);
        store.responses.find((r) => r.id === r2.json().id)!.createdAt = new Date(2020, 0, 2);
        store.responses.find((r) => r.id === r3.json().id)!.createdAt = new Date(2020, 0, 3);

        const response = await fastify.inject({ method: 'GET', url: '/pages/p/responses?latest=1' });
        const json = response.json();
        expect(json.count).toBe(1);
        expect(json.responses[0].payload).toEqual({ n: 3 });
      });

      it('also accepts ?latest=true', async () => {
        await fastify.inject({ method: 'POST', url: '/pages/p/responses', payload: { payload: { n: 1 } } });

        const response = await fastify.inject({ method: 'GET', url: '/pages/p/responses?latest=true' });
        expect(response.json().count).toBe(1);
      });

      it('404s for an unknown slug', async () => {
        const response = await fastify.inject({ method: 'GET', url: '/pages/missing/responses?latest=1' });
        expect(response.statusCode).toBe(404);
      });
    });
  });

  describe('POST /pages/:slug/responses/:id/processed', () => {
    it('marks a response processed exactly once, idempotently', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P', html: '<html/>' },
      });
      const created = await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses',
        payload: { payload: {} },
      });
      const id = created.json().id;

      const response = await fastify.inject({
        method: 'POST',
        url: `/pages/p/responses/${id}/processed`,
        payload: { processed_by: 'agent-1' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id, processed_by: 'agent-1' });

      // Re-marking is a no-op success (append-only semantics preserved).
      const again = await fastify.inject({
        method: 'POST',
        url: `/pages/p/responses/${id}/processed`,
        payload: { processed_by: 'agent-2' },
      });
      expect(again.statusCode).toBe(200);
      expect(again.json().processed_by).toBe('agent-2');
    });

    it('404s for an unknown response id', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P', html: '<html/>' },
      });
      const response = await fastify.inject({
        method: 'POST',
        url: '/pages/p/responses/99999/processed',
        payload: { processed_by: 'agent-1' },
      });
      expect(response.statusCode).toBe(404);
    });
  });

  describe('POST /pages/:slug/archive', () => {
    it('archives a page and 404s on an unknown slug', async () => {
      await fastify.inject({
        method: 'POST',
        url: '/pages',
        payload: { slug: 'p', title: 'P', html: '<html/>' },
      });

      const response = await fastify.inject({ method: 'POST', url: '/pages/p/archive' });
      expect(response.statusCode).toBe(200);
      expect(response.json().archived_at).toBeTruthy();

      const missing = await fastify.inject({ method: 'POST', url: '/pages/missing/archive' });
      expect(missing.statusCode).toBe(404);
    });
  });
});

describe('formatResponseNotifyBody', () => {
  it('prefers the note when present', () => {
    expect(formatResponseNotifyBody('my note', '#anchor')).toBe('my note');
  });
  it('falls back to the anchor when no note', () => {
    expect(formatResponseNotifyBody(null, '#row-3')).toBe('New response anchored to "#row-3".');
  });
  it('falls back to a generic line when neither is present', () => {
    expect(formatResponseNotifyBody(null, null)).toBe('New response received.');
  });
});
