/**
 * The instance's rules file: zones, watched trackers, defaults.
 *
 * It is instance data and lives outside the repository; `EXAMPLE_rules.json`
 * in the package shows the shape. The file is read at boot and again on each
 * poll when its modification time changes, so a threshold change needs no
 * restart. A file that fails to parse keeps the last good rules and reports
 * once per bad version (the caller turns that into one `notice`).
 */

import { readFile, stat } from 'node:fs/promises';
import type { FastifyBaseLogger } from 'fastify';
import { DEFAULT_RULES_DEFAULTS, type Rules, type TrackerRuleEntry, type Zone } from './types.js';

export class RulesFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RulesFileError';
  }
}

/** Validate a parsed rules document. Throws RulesFileError with the first problem. */
export function parseRules(doc: unknown): Rules {
  const root = asObject(doc, 'the rules file');

  const zones: Record<string, Zone> = {};
  if (root.zones !== undefined) {
    const raw = asObject(root.zones, 'zones');
    for (const [name, value] of Object.entries(raw)) {
      const z = asObject(value, `zones.${name}`);
      zones[name] = {
        latitude: num(z.latitude, `zones.${name}.latitude`, -90, 90),
        longitude: num(z.longitude, `zones.${name}.longitude`, -180, 180),
        radiusMeters: num(z.radiusMeters, `zones.${name}.radiusMeters`, 0),
      };
    }
  }

  const defaultsRaw = root.defaults === undefined ? {} : asObject(root.defaults, 'defaults');
  const defaults = {
    remindHours: optNum(defaultsRaw.remindHours, 'defaults.remindHours', 0) ?? DEFAULT_RULES_DEFAULTS.remindHours,
    defaultAccuracyMeters:
      optNum(defaultsRaw.defaultAccuracyMeters, 'defaults.defaultAccuracyMeters', 0) ??
      DEFAULT_RULES_DEFAULTS.defaultAccuracyMeters,
    staleHours: optNum(defaultsRaw.staleHours, 'defaults.staleHours', 0) ?? DEFAULT_RULES_DEFAULTS.staleHours,
    // `jitterMeters` is the old name of `ceilingMeters`; the new name wins.
    ceilingMeters:
      optPositive(defaultsRaw.ceilingMeters, 'defaults.ceilingMeters') ??
      optNum(defaultsRaw.jitterMeters, 'defaults.jitterMeters', 0) ??
      DEFAULT_RULES_DEFAULTS.ceilingMeters,
    anchorFixes:
      optInt(defaultsRaw.anchorFixes, 'defaults.anchorFixes', 1) ?? DEFAULT_RULES_DEFAULTS.anchorFixes,
    closeFixes:
      optInt(defaultsRaw.closeFixes, 'defaults.closeFixes', 1) ?? DEFAULT_RULES_DEFAULTS.closeFixes,
    clusterMeters:
      optNum(defaultsRaw.clusterMeters, 'defaults.clusterMeters', 0) ?? DEFAULT_RULES_DEFAULTS.clusterMeters,
    breakRun: optInt(defaultsRaw.breakRun, 'defaults.breakRun', 1) ?? DEFAULT_RULES_DEFAULTS.breakRun,
    ignoreWeakOwnFixes:
      optBool(defaultsRaw.ignoreWeakOwnFixes, 'defaults.ignoreWeakOwnFixes') ??
      DEFAULT_RULES_DEFAULTS.ignoreWeakOwnFixes,
    weakRssi: optNegative(defaultsRaw.weakRssi, 'defaults.weakRssi') ?? DEFAULT_RULES_DEFAULTS.weakRssi,
    weakDropDb: optPositive(defaultsRaw.weakDropDb, 'defaults.weakDropDb') ?? DEFAULT_RULES_DEFAULTS.weakDropDb,
    weakWindowMinutes:
      optPositive(defaultsRaw.weakWindowMinutes, 'defaults.weakWindowMinutes') ??
      DEFAULT_RULES_DEFAULTS.weakWindowMinutes,
    movingSpeed: optPositive(defaultsRaw.movingSpeed, 'defaults.movingSpeed') ?? DEFAULT_RULES_DEFAULTS.movingSpeed,
    withOwner: optBool(defaultsRaw.withOwner, 'defaults.withOwner') ?? DEFAULT_RULES_DEFAULTS.withOwner,
    withOwnerMeters:
      optPositive(defaultsRaw.withOwnerMeters, 'defaults.withOwnerMeters') ?? DEFAULT_RULES_DEFAULTS.withOwnerMeters,
    withOwnerMinutes:
      optPositive(defaultsRaw.withOwnerMinutes, 'defaults.withOwnerMinutes') ??
      DEFAULT_RULES_DEFAULTS.withOwnerMinutes,
    withOwnerSpeed:
      optPositive(defaultsRaw.withOwnerSpeed, 'defaults.withOwnerSpeed') ?? DEFAULT_RULES_DEFAULTS.withOwnerSpeed,
    withOwnerSpeedFactor:
      optNum(defaultsRaw.withOwnerSpeedFactor, 'defaults.withOwnerSpeedFactor', 0) ??
      DEFAULT_RULES_DEFAULTS.withOwnerSpeedFactor,
    withOwnerSpeedCap:
      optPositive(defaultsRaw.withOwnerSpeedCap, 'defaults.withOwnerSpeedCap') ?? DEFAULT_RULES_DEFAULTS.withOwnerSpeedCap,
    withOwnerSpeedSeconds:
      optNum(defaultsRaw.withOwnerSpeedSeconds, 'defaults.withOwnerSpeedSeconds', 0) ??
      DEFAULT_RULES_DEFAULTS.withOwnerSpeedSeconds,
    withOwnerHoldMinutes:
      optNum(defaultsRaw.withOwnerHoldMinutes, 'defaults.withOwnerHoldMinutes', 0) ??
      DEFAULT_RULES_DEFAULTS.withOwnerHoldMinutes,
    withOwnerAsk: optBool(defaultsRaw.withOwnerAsk, 'defaults.withOwnerAsk') ?? DEFAULT_RULES_DEFAULTS.withOwnerAsk,
    newestOwnMinutes:
      optPositive(defaultsRaw.newestOwnMinutes, 'defaults.newestOwnMinutes') ?? DEFAULT_RULES_DEFAULTS.newestOwnMinutes,
  };

  const trackers: TrackerRuleEntry[] = [];
  if (root.trackers !== undefined) {
    if (!Array.isArray(root.trackers)) throw new RulesFileError('trackers must be a list');
    root.trackers.forEach((value, i) => {
      const where = `trackers[${i}]`;
      const t = asObject(value, where);
      const match = asObject(t.match, `${where}.match`);
      const name = optString(match.name, `${where}.match.name`);
      const id = optString(match.id, `${where}.match.id`);
      if (name === undefined && id === undefined) {
        throw new RulesFileError(`${where}.match needs a name or an id`);
      }
      const zone = optString(t.zone, `${where}.zone`);
      if (zone !== undefined && !(zone in zones)) {
        throw new RulesFileError(`${where}.zone names an unknown zone`);
      }
      const staleHours = optNum(t.staleHours, `${where}.staleHours`, 0);
      const ceilingMeters = optPositive(t.ceilingMeters, `${where}.ceilingMeters`);
      // The old name, validated as it always was so an existing file still parses.
      const jitterMeters = optNum(t.jitterMeters, `${where}.jitterMeters`, 0);
      const anchorFixes = optInt(t.anchorFixes, `${where}.anchorFixes`, 1);
      const closeFixes = optInt(t.closeFixes, `${where}.closeFixes`, 1);
      const strangerPing = optBool(t.strangerPing, `${where}.strangerPing`);
      const missing = optBool(t.missing, `${where}.missing`);
      const clusterMeters = optNum(t.clusterMeters, `${where}.clusterMeters`, 0);
      const breakRun = optInt(t.breakRun, `${where}.breakRun`, 1);
      const ignoreWeakOwnFixes = optBool(t.ignoreWeakOwnFixes, `${where}.ignoreWeakOwnFixes`);
      const weakRssi = optNegative(t.weakRssi, `${where}.weakRssi`);
      const weakDropDb = optPositive(t.weakDropDb, `${where}.weakDropDb`);
      const weakWindowMinutes = optPositive(t.weakWindowMinutes, `${where}.weakWindowMinutes`);
      const movingSpeed = optPositive(t.movingSpeed, `${where}.movingSpeed`);
      const withOwner = optBool(t.withOwner, `${where}.withOwner`);
      const withOwnerMeters = optPositive(t.withOwnerMeters, `${where}.withOwnerMeters`);
      const withOwnerMinutes = optPositive(t.withOwnerMinutes, `${where}.withOwnerMinutes`);
      const withOwnerSpeed = optPositive(t.withOwnerSpeed, `${where}.withOwnerSpeed`);
      const withOwnerSpeedFactor = optNum(t.withOwnerSpeedFactor, `${where}.withOwnerSpeedFactor`, 0);
      const withOwnerSpeedCap = optPositive(t.withOwnerSpeedCap, `${where}.withOwnerSpeedCap`);
      const withOwnerSpeedSeconds = optNum(t.withOwnerSpeedSeconds, `${where}.withOwnerSpeedSeconds`, 0);
      const withOwnerHoldMinutes = optNum(t.withOwnerHoldMinutes, `${where}.withOwnerHoldMinutes`, 0);
      const withOwnerAsk = optBool(t.withOwnerAsk, `${where}.withOwnerAsk`);
      const newestOwnMinutes = optPositive(t.newestOwnMinutes, `${where}.newestOwnMinutes`);
      trackers.push({
        match: { ...(name !== undefined ? { name } : {}), ...(id !== undefined ? { id } : {}) },
        ...(staleHours !== undefined ? { staleHours } : {}),
        ...(zone !== undefined ? { zone } : {}),
        ...(ceilingMeters !== undefined ? { ceilingMeters } : {}),
        ...(jitterMeters !== undefined ? { jitterMeters } : {}),
        ...(anchorFixes !== undefined ? { anchorFixes } : {}),
        ...(closeFixes !== undefined ? { closeFixes } : {}),
        ...(strangerPing !== undefined ? { strangerPing } : {}),
        ...(missing !== undefined ? { missing } : {}),
        ...(clusterMeters !== undefined ? { clusterMeters } : {}),
        ...(breakRun !== undefined ? { breakRun } : {}),
        ...(ignoreWeakOwnFixes !== undefined ? { ignoreWeakOwnFixes } : {}),
        ...(weakRssi !== undefined ? { weakRssi } : {}),
        ...(weakDropDb !== undefined ? { weakDropDb } : {}),
        ...(weakWindowMinutes !== undefined ? { weakWindowMinutes } : {}),
        ...(movingSpeed !== undefined ? { movingSpeed } : {}),
        ...(withOwner !== undefined ? { withOwner } : {}),
        ...(withOwnerMeters !== undefined ? { withOwnerMeters } : {}),
        ...(withOwnerMinutes !== undefined ? { withOwnerMinutes } : {}),
        ...(withOwnerSpeed !== undefined ? { withOwnerSpeed } : {}),
        ...(withOwnerSpeedFactor !== undefined ? { withOwnerSpeedFactor } : {}),
        ...(withOwnerSpeedCap !== undefined ? { withOwnerSpeedCap } : {}),
        ...(withOwnerSpeedSeconds !== undefined ? { withOwnerSpeedSeconds } : {}),
        ...(withOwnerHoldMinutes !== undefined ? { withOwnerHoldMinutes } : {}),
        ...(withOwnerAsk !== undefined ? { withOwnerAsk } : {}),
        ...(newestOwnMinutes !== undefined ? { newestOwnMinutes } : {}),
      });
    });
  }

  return { zones, trackers, defaults };
}

export interface RulesSource {
  /** The current rules, or null when there are none to apply. */
  current(): Promise<Rules | null>;
}

export class RulesFile implements RulesSource {
  private rules: Rules | null = null;
  private loadedMtimeMs: number | null = null;
  private reportedMtimeMs: number | null = null;

  constructor(
    private readonly path: string,
    private readonly log: FastifyBaseLogger,
    /** Called once per bad version of the file, with the parse problem. */
    private readonly onInvalid: (message: string) => Promise<void> | void = () => {}
  ) {}

  async current(): Promise<Rules | null> {
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(this.path)).mtimeMs;
    } catch (err) {
      if (this.reportedMtimeMs !== -1) {
        this.reportedMtimeMs = -1;
        this.log.warn(
          { err: (err as Error).message },
          this.rules
            ? 'Trackers: rules file unreadable, keeping the last good rules'
            : 'Trackers: rules file unreadable, raising nothing until it is'
        );
      }
      return this.rules;
    }

    if (mtimeMs === this.loadedMtimeMs) return this.rules;

    try {
      const text = await readFile(this.path, 'utf8');
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch (err) {
        throw new RulesFileError(`not valid JSON (${(err as Error).message})`);
      }
      this.rules = parseRules(doc);
      this.loadedMtimeMs = mtimeMs;
      this.reportedMtimeMs = null;
      this.log.info(
        { trackers: this.rules.trackers.length, zones: Object.keys(this.rules.zones).length },
        'Trackers: rules loaded'
      );
    } catch (err) {
      if (this.reportedMtimeMs !== mtimeMs) {
        this.reportedMtimeMs = mtimeMs;
        const message = (err as Error).message;
        this.log.warn({ err: message }, 'Trackers: rules file failed to parse, keeping the last good rules');
        await this.onInvalid(message);
      }
    }
    return this.rules;
  }
}

// ── validation helpers ────────────────────────────────────────────────────

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RulesFileError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function num(value: unknown, where: string, min?: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RulesFileError(`${where} must be a number`);
  }
  if (min !== undefined && value < min) throw new RulesFileError(`${where} must be at least ${min}`);
  if (max !== undefined && value > max) throw new RulesFileError(`${where} must be at most ${max}`);
  return value;
}

function optNum(value: unknown, where: string, min?: number): number | undefined {
  return value === undefined ? undefined : num(value, where, min);
}

function optInt(value: unknown, where: string, min: number): number | undefined {
  const n = optNum(value, where, min);
  if (n !== undefined && !Number.isInteger(n)) throw new RulesFileError(`${where} must be a whole number`);
  return n;
}

/** A number above zero. */
function optPositive(value: unknown, where: string): number | undefined {
  const n = optNum(value, where);
  if (n !== undefined && n <= 0) throw new RulesFileError(`${where} must be greater than 0`);
  return n;
}

/** A number below zero. */
function optNegative(value: unknown, where: string): number | undefined {
  const n = optNum(value, where);
  if (n !== undefined && n >= 0) throw new RulesFileError(`${where} must be less than 0`);
  return n;
}

function optBool(value: unknown, where: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new RulesFileError(`${where} must be true or false`);
  return value;
}

function optString(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RulesFileError(`${where} must be a non-empty string`);
  }
  return value;
}
