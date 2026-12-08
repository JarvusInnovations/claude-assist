import { describe, expect, it } from 'bun:test';
import Fastify from 'fastify';
import fastifyEnv from '@fastify/env';
import { envSchema } from './env.js';

/** Validate `data` against the host's env schema, as the env plugin does. */
async function load(data: Record<string, string>) {
  const app = Fastify();
  await app.register(fastifyEnv, {
    confKey: 'config',
    schema: envSchema,
    data: { DATABASE_URL: 'postgres://example.invalid/db', ...data },
    ajv: {
      customOptions(ajvInstance) {
        ajvInstance.opts.coerceTypes = true;
        return ajvInstance;
      },
    },
  });
  await app.ready();
  const config = (app as unknown as { config: Record<string, unknown> }).config;
  await app.close();
  return config;
}

describe('env schema: location', () => {
  it('LOCATION_REQUEST_SECONDS defaults to 60 and accepts 1 to 600', async () => {
    expect((await load({})).LOCATION_REQUEST_SECONDS).toBe(60);
    expect((await load({ LOCATION_REQUEST_SECONDS: '600' })).LOCATION_REQUEST_SECONDS).toBe(600);
    await expect(load({ LOCATION_REQUEST_SECONDS: '601' })).rejects.toThrow();
    await expect(load({ LOCATION_REQUEST_SECONDS: '0' })).rejects.toThrow();
  });
});
