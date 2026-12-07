/**
 * Whose phone reported a fix (specs/modules/trackers.md, "Whose phone
 * reported it"). The own reporters are learned from reporting devices' own
 * fixes; a fix is classed when read, so a fix stored before its reporter was
 * learned is classed correctly later.
 */

import type { OwnReporterRow, ReporterClass } from './types.js';

/** The learned own reporter ids, by provider. */
export type OwnReporters = Map<string, Set<string>>;

export function ownReporterIndex(rows: OwnReporterRow[]): OwnReporters {
  const index: OwnReporters = new Map();
  for (const r of rows) {
    const set = index.get(r.provider) ?? new Set<string>();
    set.add(r.reporter_id);
    index.set(r.provider, set);
  }
  return index;
}

export function ownIdsFor(index: OwnReporters, provider: string): string[] {
  return [...(index.get(provider) ?? [])];
}

export function classifyReporter(reportedBy: string | null, own: ReadonlySet<string> | undefined): ReporterClass {
  if (reportedBy === null || reportedBy === '') return 'unknown';
  return own?.has(reportedBy) ? 'own' : 'other';
}
