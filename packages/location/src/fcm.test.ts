/**
 * The fcm requester against a stub fetch: no network. The key pair is made
 * here, for this test only.
 */

import { describe, expect, it } from 'bun:test';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FCM_SCOPE, FcmRequester, readServiceAccountKey, type FetchLike } from './fcm.js';
import { isUnregistered } from './types.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = {
  project_id: 'example-project',
  client_email: 'sender@example-project.example.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  token_uri: 'https://oauth.example.com/token',
};
const NOW = Date.UTC(2026, 0, 1, 12);

interface Call {
  url: string;
  init: RequestInit;
}

function stubFetch(send: () => Response) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init = {}) => {
    calls.push({ url, init });
    if (url === KEY.token_uri) return Response.json({ access_token: 'fake-access', expires_in: 3600, token_type: 'Bearer' });
    return send();
  };
  return { calls, fetchImpl };
}

describe('FcmRequester', () => {
  it('signs a JWT, exchanges it, and sends a data-only high-priority message with the TTL', async () => {
    const { calls, fetchImpl } = stubFetch(() => Response.json({ name: 'projects/example-project/messages/1' }));
    await new FcmRequester(KEY, fetchImpl, () => NOW).request('fake-device-token', 'fake-request-id', 60);

    expect(calls).toHaveLength(2);
    const exchange = new URLSearchParams(calls[0]!.init.body as string);
    expect(exchange.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, c, s] = exchange.get('assertion')!.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${h}.${c}`);
    expect(verifier.verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(c!, 'base64url').toString())).toEqual({
      iss: KEY.client_email,
      scope: FCM_SCOPE,
      aud: KEY.token_uri,
      iat: NOW / 1000,
      exp: NOW / 1000 + 3600,
    });

    expect(calls[1]!.url).toBe('https://fcm.googleapis.com/v1/projects/example-project/messages:send');
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer fake-access');
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
      message: {
        token: 'fake-device-token',
        data: { type: 'location-request', request_id: 'fake-request-id' },
        android: { priority: 'HIGH', ttl: '60s' },
      },
    });
  });

  it('reuses the access token until shortly before it expires', async () => {
    let now = NOW;
    const { calls, fetchImpl } = stubFetch(() => Response.json({}));
    const r = new FcmRequester(KEY, fetchImpl, () => now);
    await r.request('fake-device-token', 'r1', 60);
    now += 30 * 60_000;
    await r.request('fake-device-token', 'r2', 60);
    expect(calls.filter((c) => c.url === KEY.token_uri)).toHaveLength(1);
    now += 30 * 60_000;
    await r.request('fake-device-token', 'r3', 60);
    expect(calls.filter((c) => c.url === KEY.token_uri)).toHaveLength(2);
  });

  it('UNREGISTERED throws unregistered', async () => {
    const { fetchImpl } = stubFetch(() =>
      Response.json(
        {
          error: {
            code: 404,
            message: 'Requested entity was not found.',
            status: 'NOT_FOUND',
            details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
          },
        },
        { status: 404 }
      )
    );
    const err = await new FcmRequester(KEY, fetchImpl, () => NOW).request('fake-device-token', 'r', 60).catch((e) => e);
    expect(isUnregistered(err)).toBe(true);
  });

  it('any other failure throws failed, naming neither token', async () => {
    const { fetchImpl } = stubFetch(() =>
      Response.json({ error: { code: 503, status: 'UNAVAILABLE', details: [{ errorCode: 'UNAVAILABLE' }] } }, { status: 503 })
    );
    const err = await new FcmRequester(KEY, fetchImpl, () => NOW).request('fake-device-token', 'r', 60).catch((e) => e);
    expect(isUnregistered(err)).toBe(false);
    expect(err.message).toBe('fcm: send failed with HTTP 503 UNAVAILABLE');
    expect(err.message).not.toContain('fake-');
  });

  it('readServiceAccountKey reads the fields it needs and refuses a key without them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'location-key-'));
    try {
      const good = join(dir, 'key.json');
      await writeFile(good, JSON.stringify({ type: 'service_account', ...KEY }));
      expect(readServiceAccountKey(good)).toEqual(KEY);
      const bad = join(dir, 'bad.json');
      await writeFile(bad, JSON.stringify({ project_id: 'example-project' }));
      expect(() => readServiceAccountKey(bad)).toThrow('has no client_email');
      expect(() => readServiceAccountKey(join(dir, 'missing.json'))).toThrow('ENOENT');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
