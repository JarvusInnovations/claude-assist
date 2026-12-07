/** Shared test helpers. Every id, name and coordinate is invented. */

import type { FastifyBaseLogger } from 'fastify';

export const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLog,
  level: 'silent',
} as unknown as FastifyBaseLogger;

export const HOUR = 60 * 60 * 1000;
export const T0 = new Date('2026-01-01T00:00:00Z');
export const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

/** Degrees of latitude for a distance in meters (about 111.2 km per degree). */
export const north = (meters: number) => meters / 111_195;
