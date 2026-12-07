/**
 * The module never holds the vendor payload (specs/modules/trackers.md, "A
 * provider hands over named fields"). The types make `raw` unreachable for
 * typed code; this scan keeps it from coming back through an untyped corner:
 * no source or test in the package names a property called `raw`.
 */

import { describe, expect, it } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const SRC = import.meta.dir;
const SELF = 'no-raw.test.ts';

/** `x.raw`, `raw:`, `raw?:`, `['raw']`; not `raw_h_accuracy` and not a local `const raw`. */
const RAW_PROPERTY = /\.raw\b|\braw\??\s*:|\[\s*['"]raw['"]\s*\]/;

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(path)));
    else if (entry.name.endsWith('.ts') && entry.name !== SELF) out.push(path);
  }
  return out;
}

describe('no raw payload', () => {
  it('no source or test in the package names a property called raw', async () => {
    const files = await sources(SRC);
    expect(files.length).toBeGreaterThan(5);
    const hits: string[] = [];
    for (const file of files) {
      const lines = (await readFile(file, 'utf8')).split('\n');
      lines.forEach((line, i) => {
        if (RAW_PROPERTY.test(line)) hits.push(`${relative(SRC, file)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('the pattern catches the shapes it is meant to', () => {
    for (const line of ['t.raw', 'raw: stripped', 'raw?: unknown', "row['raw']"]) {
      expect(RAW_PROPERTY.test(line)).toBe(true);
    }
    for (const line of ["'raw_h_accuracy'", 'const raw = x;', 'rawTx']) {
      expect(RAW_PROPERTY.test(line)).toBe(false);
    }
  });
});
