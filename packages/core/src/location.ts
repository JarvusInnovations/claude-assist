/**
 * Location contract — what the location module offers other modules.
 *
 * The location module (specs/modules/location.md) keeps the positions the
 * owner's own devices report and can ask them for a fresh one. It decorates
 * `fastify.location` with this interface. A reader takes the interface; a test
 * satisfies it with a stub. A reader works without it: when
 * `fastify.location` is absent it behaves as if no device had registered.
 *
 * A position is where one device was at a stated time, within its accuracy.
 * Nothing here says where the owner is.
 */

/** Why a device took a position. A new reason is a spec change. */
export type LocationTrigger = 'request' | 'periodic' | 'foreground';

export interface LocationPosition {
  id: string;
  device_id: string;
  /** When the device took the position. */
  at: Date;
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  altitude_meters: number | null;
  speed_mps: number | null;
  heading_degrees: number | null;
  trigger: LocationTrigger;
  /** The request this position answers, when it answers one. */
  request_id: string | null;
  /** When the module stored it. */
  received_at: Date;
}

/** A registered device as other modules see it. The push token is never part of it. */
export interface LocationDevice {
  device_id: string;
  name: string;
  platform: string;
  /** The push kind it registered with (e.g. `fcm`), or null without push. */
  push_kind: string | null;
  /** True when it has push and a requester for that kind is configured. */
  can_ask: boolean;
  registered_at: Date;
  /** Its newest position, or null before the first. */
  latest: LocationPosition | null;
}

/**
 * How a request stands: `pending` from when it was sent until answered or
 * `requestSeconds` have passed; `answered` once a position carrying its id is
 * stored (even late); `failed` when the requester could not send it;
 * `timed_out` otherwise.
 */
export type LocationRequestStatus = 'pending' | 'answered' | 'timed_out' | 'failed';

export interface LocationRequest {
  id: string;
  device_id: string;
  /** The caller's short reason, e.g. `agent` or `trackers:stranger-ping`. */
  reason: string;
  sent_at: Date;
  /** sent_at + requestSeconds: when it stops being pending. */
  expires_at: Date;
  answered_at: Date | null;
  /** The position that answered it. */
  position_id: string | null;
  /** Why the requester could not send it; `unregistered` when the token was dead. */
  error: string | null;
  status: LocationRequestStatus;
}

export type LocationPositionListener = (position: LocationPosition) => void;

export interface LocationService {
  /** The registered devices (retired ones are not). */
  devices(): Promise<LocationDevice[]>;
  /** That device's position nearest in time to `at`, before or after, within `withinSeconds`; else null. */
  nearest(deviceId: string, at: Date, withinSeconds: number): Promise<LocationPosition | null>;
  /** Its newest position. */
  latest(deviceId: string): Promise<LocationPosition | null>;
  /** One stored position by id (e.g. a request's `position_id`), or null. */
  position(id: string): Promise<LocationPosition | null>;
  /**
   * Ask every registered device that has push for a position now: one request
   * per device, joining a request already pending for that device.
   */
  request(reason: string): Promise<LocationRequest[]>;
  /** The current state of the given requests (unknown ids are left out). */
  requests(ids: string[]): Promise<LocationRequest[]>;
  /** Every stored position, as it is stored. Returns a function that removes the listener. */
  on(event: 'position', listener: LocationPositionListener): () => void;
}
