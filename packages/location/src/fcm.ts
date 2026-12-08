/**
 * The `fcm` requester: Firebase Cloud Messaging, HTTP v1 API.
 *
 * Sends a data-only, high-priority message
 * `{ "type": "location-request", "request_id": "…" }` with a time to live of
 * `requestSeconds`, so a phone that comes back online later is not woken for
 * a question nobody is still asking.
 *
 * It authenticates with a service account key file: a JWT signed with the
 * key (RS256, node:crypto) is exchanged at the key's token URI for an access
 * token, which is cached until shortly before it expires. A send answered
 * with the FCM error code `UNREGISTERED` means the token is dead and throws
 * `unregistered`; anything else throws `failed`. `INVALID_ARGUMENT` and
 * `SENDER_ID_MISMATCH` stay recorded errors: the FCM docs give the first
 * causes other than the token, and the second means this sender is not the
 * one the token belongs to, which a wrong key file would cause on every
 * device at once.
 *
 * Every call has a timeout, so a hung connection cannot hold a request (or a
 * caller waiting on it) for longer than `timeoutMs`. Parallel sends share one
 * in-flight token exchange.
 *
 * Neither the token nor the key appears in an error message or a log line.
 */

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LocationRequesterError, type LocationRequester } from './types.js';

export const FCM_KIND = 'fcm';
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_ENDPOINT = 'https://fcm.googleapis.com/v1/projects';
/** Asked-for lifetime of the signed assertion. */
const ASSERTION_SECONDS = 3600;
/** Refresh the access token this long before it expires. */
const REFRESH_EARLY_MS = 60_000;
/** The longest one HTTP call to Google may take. */
export const FCM_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The fields of a service account key file the requester uses. */
export interface ServiceAccountKey {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** Read and check a service account key file. Throws a message that names no secret. */
export function readServiceAccountKey(path: string): ServiceAccountKey {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`could not read the service account key file (${(err as NodeJS.ErrnoException).code ?? 'invalid JSON'})`);
  }
  const k = doc as Record<string, unknown>;
  for (const field of ['project_id', 'client_email', 'private_key'] as const) {
    if (typeof k?.[field] !== 'string' || (k[field] as string).trim() === '') {
      throw new Error(`the service account key file has no ${field}`);
    }
  }
  return {
    project_id: k.project_id as string,
    client_email: k.client_email as string,
    private_key: k.private_key as string,
    ...(typeof k.token_uri === 'string' ? { token_uri: k.token_uri } : {}),
  };
}

const b64url = (input: string | Buffer) => Buffer.from(input).toString('base64url');

/** A signed RS256 JWT assertion for the OAuth 2.0 JWT bearer grant. */
export function signAssertion(key: ServiceAccountKey, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: key.client_email,
      scope: FCM_SCOPE,
      aud: key.token_uri ?? DEFAULT_TOKEN_URI,
      iat,
      exp: iat + ASSERTION_SECONDS,
    })
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  signer.end();
  return `${header}.${claims}.${b64url(signer.sign(key.private_key))}`;
}

/** The FCM message body for one request. Data-only: no `notification`. */
export function fcmMessage(token: string, requestId: string, ttlSeconds: number) {
  return {
    message: {
      token,
      data: { type: 'location-request', request_id: requestId },
      android: { priority: 'HIGH', ttl: `${Math.max(0, Math.round(ttlSeconds))}s` },
    },
  };
}

/** True when an FCM error body carries the `UNREGISTERED` error code. */
export function isUnregisteredBody(body: unknown): boolean {
  const details = (body as { error?: { details?: unknown } })?.error?.details;
  if (!Array.isArray(details)) return false;
  return details.some((d) => (d as { errorCode?: unknown })?.errorCode === 'UNREGISTERED');
}

/**
 * Read a key file and prove it can sign, so a broken key is found at boot
 * rather than on the first request. Throws a message that names no secret.
 */
export function loadServiceAccountKey(path: string, nowMs = Date.now()): ServiceAccountKey {
  const key = readServiceAccountKey(path);
  try {
    signAssertion(key, nowMs);
  } catch {
    throw new Error('the service account key file has a private_key that cannot sign');
  }
  return key;
}

export class FcmRequester implements LocationRequester {
  readonly kind = FCM_KIND;
  private accessToken: { value: string; expiresAtMs: number } | null = null;
  private exchanging: Promise<string> | null = null;

  constructor(
    private readonly key: ServiceAccountKey,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly nowMs: () => number = Date.now,
    private readonly timeoutMs: number = FCM_TIMEOUT_MS
  ) {}

  async request(token: string, requestId: string, ttlSeconds: number): Promise<void> {
    const access = await this.token();
    let res: Response;
    try {
      res = await this.fetchImpl(`${FCM_ENDPOINT}/${encodeURIComponent(this.key.project_id)}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
        body: JSON.stringify(fcmMessage(token, requestId, ttlSeconds)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new LocationRequesterError('failed', `fcm: send failed (${(err as Error).name})`, { cause: err });
    }
    if (res.ok) return;
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // no JSON body
    }
    if (isUnregisteredBody(body)) {
      throw new LocationRequesterError('unregistered', 'fcm: the registration token is no longer valid');
    }
    if (res.status === 401) this.accessToken = null;
    const status = (body as { error?: { status?: unknown } })?.error?.status;
    throw new LocationRequesterError(
      'failed',
      `fcm: send failed with HTTP ${res.status}${typeof status === 'string' ? ` ${status}` : ''}`
    );
  }

  private token(): Promise<string> {
    const now = this.nowMs();
    if (this.accessToken && now < this.accessToken.expiresAtMs - REFRESH_EARLY_MS) {
      return Promise.resolve(this.accessToken.value);
    }
    if (!this.exchanging) {
      this.exchanging = this.exchange(now).finally(() => {
        this.exchanging = null;
      });
    }
    return this.exchanging;
  }

  private async exchange(now: number): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.key.token_uri ?? DEFAULT_TOKEN_URI, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: signAssertion(this.key, now),
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new LocationRequesterError('failed', `fcm: token exchange failed (${(err as Error).name})`, { cause: err });
    }
    if (!res.ok) throw new LocationRequesterError('failed', `fcm: token exchange failed with HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (typeof body?.access_token !== 'string') {
      throw new LocationRequesterError('failed', 'fcm: token exchange returned no access token');
    }
    const seconds = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    this.accessToken = { value: body.access_token, expiresAtMs: now + seconds * 1000 };
    return body.access_token;
  }
}
