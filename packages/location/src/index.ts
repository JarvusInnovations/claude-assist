/**
 * Location module — where the owner's own devices are, reported by the
 * devices themselves: a position on a schedule, and a fresh one when the
 * service asks. The positions are kept, so the module is also the record of
 * where a device has been. See specs/modules/location.md.
 *
 * It decorates the host with `fastify.location` (core's LocationService), so
 * other modules read it without importing this package.
 *
 * Degrade, don't fail: no service account key file means no requester;
 * devices still register and report, nothing is asked, and it says so once
 * at boot.
 */

import type { FastifyInstance } from 'fastify';
import type postgres from 'postgres';
import { createPlugin, type LocationPluginConfig, type PluginOptions } from '@jarvus/claude-assist-core';
import { FcmRequester, loadServiceAccountKey } from './fcm.js';
import { registerLocationRoutes } from './routes.js';
import { DEFAULT_REQUEST_SECONDS, LocationModule } from './service.js';
import { PgLocationStore } from './store.js';
import type { LocationRequester } from './types.js';

declare module 'fastify' {
  interface FastifyInstance {
    sql: postgres.Sql;
  }
}

export default createPlugin('location', async (fastify: FastifyInstance, options: PluginOptions) => {
  const config: LocationPluginConfig = options.locationConfig ?? {};
  const requestSeconds = config.requestSeconds ?? DEFAULT_REQUEST_SECONDS;

  const requesters: LocationRequester[] = [];
  if (config.fcmServiceAccountFile) {
    try {
      requesters.push(new FcmRequester(loadServiceAccountKey(config.fcmServiceAccountFile)));
    } catch (err) {
      fastify.log.error(
        { error: (err as Error).message },
        'Location: the fcm service account key file is unusable; devices register and report, nothing is asked'
      );
    }
  } else {
    fastify.log.info(
      'Location: LOCATION_FCM_SERVICE_ACCOUNT_FILE unset, no requester; devices register and report, nothing is asked'
    );
  }

  const location = new LocationModule({
    store: new PgLocationStore(fastify.sql),
    requesters,
    requestSeconds,
    log: fastify.log,
  });
  fastify.decorate('location', location);
  await fastify.register(registerLocationRoutes, { location });

  fastify.log.info({ requesters: location.requesterKinds, requestSeconds }, 'Location module loaded');
});

export * from './types.js';
export { LocationModule, DEFAULT_REQUEST_SECONDS, toPosition, type LocationModuleOptions } from './service.js';
export { PgLocationStore, nearer, isUuid, type LocationStore, type PositionQuery, type RequestQuery } from './store.js';
export { MemoryLocationStore } from './memory-store.js';
export { registerLocationRoutes, MAX_WAIT_SECONDS, type LocationRoutesConfig } from './routes.js';
export { judgePosition, judgeDevice, parseOffsetTime, MAX_BATCH, MAX_FUTURE_MS } from './validate.js';
export {
  FcmRequester,
  FCM_KIND,
  FCM_SCOPE,
  fcmMessage,
  isUnregisteredBody,
  readServiceAccountKey,
  loadServiceAccountKey,
  signAssertion,
  FCM_TIMEOUT_MS,
  type FetchLike,
  type ServiceAccountKey,
} from './fcm.js';
