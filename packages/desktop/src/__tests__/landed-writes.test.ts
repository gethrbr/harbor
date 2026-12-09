import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { Change, WaitingEditsResponse } from '../../../cli/src/knowledge/contract.js';
import { LANDED_MIN_AGE_MS, readTextOrNull, reportLandedWrites, type LandedDeps } from '../landed-writes.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const OLD = new Date(NOW - LANDED_MIN_AGE_MS - 1000).toISOString();

function deps(
  edits: WaitingEditsResponse['edits'] | null,
  files: Record<string, string>,
  answers: Record<string, boolean> = {}
): LandedDeps & { reported: string[] } {
  const reported: string[] = [];
  return {
    reported,
    waiting: async () => (edits === null ? null : { edits }),
    reportWritten: async (editId) => {
      reported.push(editId);
      return answers[editId] ?? true;
    },
    readText: async (path) => (path in files ? files[path]! : null),
    now: () => NOW,
  };
}

const edit = (path: string, before: string, after: string): Change => ({ type: 'file-edit', path, before, after });

describe('reportLandedWrites', () => {
  it('reports a write whose every file already holds what it asked for', async () => {
    const d = deps(
      [{ editId: 'e1', createdAt: OLD, changes: [edit('/a/CLAUDE.md', 'old', 'new'), edit('/b/AGENTS.md', 'x', 'y')] }],
      { '/a/CLAUDE.md': 'new', '/b/AGENTS.md': 'y' }
    );
    expect(await reportLandedWrites(d)).toEqual(['e1']);
  });

  it('leaves a write that is only half on disk', async () => {
    const d = deps(
      [{ editId: 'e1', createdAt: OLD, changes: [edit('/a/CLAUDE.md', 'old', 'new'), edit('/b/AGENTS.md', 'x', 'y')] }],
      { '/a/CLAUDE.md': 'new', '/b/AGENTS.md': 'x' }
    );
    expect(await reportLandedWrites(d)).toEqual([]);
    expect(d.reported).toEqual([]);
  });

  it('leaves a write that never reached the disk', async () => {
    const d = deps([{ editId: 'e1', createdAt: OLD, changes: [edit('/a/CLAUDE.md', 'old', 'new')] }], {
      '/a/CLAUDE.md': 'old',
    });
    expect(await reportLandedWrites(d)).toEqual([]);
  });

  it('leaves a write younger than ten seconds: the CLI may be about to report it', async () => {
    const young = new Date(NOW - 2000).toISOString();
    const d = deps([{ editId: 'e1', createdAt: young, changes: [edit('/a/CLAUDE.md', 'old', 'new')] }], {
      '/a/CLAUDE.md': 'new',
    });
    expect(await reportLandedWrites(d)).toEqual([]);
  });

  it('judges creates and deletes, and ignores what the server made itself', async () => {
    const d = deps(
      [
        {
          editId: 'e1',
          createdAt: OLD,
          changes: [
            { type: 'file-create', path: '/a/CLAUDE.md', text: 'hi' },
            { type: 'file-delete', path: '/a/old.md' },
            { type: 'harbor-rule', text: 'r', repoId: null },
          ],
        },
      ],
      { '/a/CLAUDE.md': 'hi' }
    );
    expect(await reportLandedWrites(d)).toEqual(['e1']);
  });

  it('never reports a write with no file of its own, or one it cannot judge', async () => {
    const d = deps(
      [
        { editId: 'server-only', createdAt: OLD, changes: [{ type: 'harbor-rule', text: 'r', repoId: null }] },
        {
          editId: 'plugin',
          createdAt: OLD,
          changes: [{ type: 'plugin-setting', path: '/s.json', plugin: 'p', value: true, before: false }],
        },
      ],
      {}
    );
    expect(await reportLandedWrites(d)).toEqual([]);
  });

  it('carries on past a refused report and an unreadable file', async () => {
    const d = {
      ...deps(
        [
          { editId: 'refused', createdAt: OLD, changes: [edit('/a', 'o', 'n')] },
          { editId: 'broken', createdAt: OLD, changes: [edit('/b', 'o', 'n')] },
          { editId: 'fine', createdAt: OLD, changes: [edit('/c', 'o', 'n')] },
        ],
        { '/a': 'n', '/c': 'n' },
        { refused: false }
      ),
      readText: async (path: string): Promise<string | null> => {
        if (path === '/b') throw new Error('EACCES');
        return path === '/a' || path === '/c' ? 'n' : null;
      },
    };
    expect(await reportLandedWrites(d)).toEqual(['fine']);
  });

  it('does nothing when the waiting list cannot be read', async () => {
    expect(await reportLandedWrites(deps(null, {}))).toEqual([]);
    const throwing = {
      ...deps([], {}),
      waiting: async (): Promise<null> => {
        throw new Error('down');
      },
    };
    expect(await reportLandedWrites(throwing)).toEqual([]);
  });
});

describe('readTextOrNull', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('reads a file, and says null for nothing or a folder', async () => {
    dir = mkdtempSync(join(tmpdir(), 'landed-'));
    writeFileSync(join(dir, 'f.md'), 'שלום\r\n');
    expect(await readTextOrNull(join(dir, 'f.md'))).toBe('שלום\r\n');
    expect(await readTextOrNull(join(dir, 'missing.md'))).toBeNull();
    expect(await readTextOrNull(dir)).toBeNull();
  });
});
