import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { HOOK_FILES } from '../install-hooks.js';

const HOOKS_SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks');

/** The sibling modules a hook file imports, static or dynamic: `'./_x.mjs'`. */
function siblingImports(file: string): string[] {
  const source = readFileSync(join(HOOKS_SRC, file), 'utf8');
  const found = new Set<string>();
  const patterns = [/\bfrom\s+['"]\.\/([^'"/]+\.mjs)['"]/g, /\bimport\s*\(\s*['"]\.\/([^'"/]+\.mjs)['"]\s*\)/g, /^\s*import\s+['"]\.\/([^'"/]+\.mjs)['"]/gm];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.add(match[1]!);
  }
  return [...found];
}

describe('the hook files init installs', () => {
  // A module an installed hook imports but the list leaves out is an import error in
  // ~/.harbor/bin on every prompt and Stop, on every host, while every unit test passes
  // (they import from the source folder). The real Gemini CLI proof caught one.
  it('include every sibling module an installed hook file imports', () => {
    const installed = new Set(HOOK_FILES);
    const missing: string[] = [];
    for (const file of HOOK_FILES) {
      for (const imported of siblingImports(file)) {
        if (!installed.has(imported)) missing.push(`${file} imports ${imported}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
