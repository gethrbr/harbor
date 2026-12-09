// A path counts as absolute by the machine's own rule (`path.isAbsolute`), not
// by a leading `/`. On Windows every path starts with a drive (C:\), so the
// old check dropped every scanned file and hidden project there, and the app
// refused every edit as "outside the scan". The Windows cases run on a
// Windows machine (CI's windows-latest); the rest run everywhere.

import { describe, expect, it } from 'vitest';

import type { KnowledgeSnapshot } from '../knowledge/contract.js';
import { scannedFrom } from '../knowledge/apply/write-through.js';
import { parseHiddenProjects } from '../knowledge/hidden-projects.js';

const onWindows = process.platform === 'win32';
const here = onWindows ? 'C:\\Users\\a\\shop' : '/Users/a/shop';
const file = onWindows ? 'C:\\Users\\a\\shop\\CLAUDE.md' : '/Users/a/shop/CLAUDE.md';

function snapshot(paths: readonly string[], repos: readonly string[]): KnowledgeSnapshot {
  return {
    items: paths.map((path) => ({ source: { path } })),
    files: [],
    repos: repos.map((path) => ({ path })),
  } as unknown as KnowledgeSnapshot;
}

describe('absolute paths, by the machine\'s own rule', () => {
  it('keeps the scan\'s absolute files and drops relative ones', () => {
    const scanned = scannedFrom(snapshot([file, 'CLAUDE.md', ''], [here, 'shop']));
    expect([...scanned.files]).toEqual([file]);
  });

  it('keeps a hidden project with an absolute path and drops a relative one', () => {
    const raw = JSON.stringify({ version: 1, projects: [{ path: here }, { path: 'shop' }] });
    expect(parseHiddenProjects(raw).map((project) => project.path)).toEqual([here]);
  });

  it.runIf(onWindows)('takes drive paths on Windows, where none starts with a slash', () => {
    expect([...scannedFrom(snapshot(['D:\\work\\AGENTS.md'], ['D:\\work'])).files]).toEqual(['D:\\work\\AGENTS.md']);
    expect(parseHiddenProjects(JSON.stringify({ version: 1, projects: [{ path: 'D:\\work' }] })).length).toBe(1);
  });
});
