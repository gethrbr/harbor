// The local log of what the action detector saw. Off unless the
// flag file exists; when on, one row per Bash call and one copy of each script body read.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported on purpose: the FILE the hook loads.
import { shadowCommandActions } from '../../hooks/_action-shadow.mjs';

interface ShadowRow {
  sessionId: string | null;
  cwd: string;
  command: string;
  actions: { action: string; why: string }[];
  files: { path: string; sha: string }[];
}

let dir: string;
let repo: string;

const rows = (): ShadowRow[] =>
  readFileSync(join(dir, 'action-shadow.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as ShadowRow);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-shadow-'));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  writeFileSync(join(repo, 'scripts/judge.py'), 'import anthropic\nclient = anthropic.Anthropic()\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('shadowCommandActions', () => {
  it('writes nothing while the flag file is absent, and still finds the actions', () => {
    expect(shadowCommandActions('python3 scripts/judge.py', repo, 's1', { dir })).toEqual([
      { action: 'spend', why: 'file:judge.py' },
    ]);
    expect(existsSync(join(dir, 'action-shadow.jsonl'))).toBe(false);
    expect(existsSync(join(dir, 'action-shadow'))).toBe(false);
  });

  it('logs the call and keeps one owner-only copy of each script read', () => {
    writeFileSync(join(dir, 'action-shadow.on'), '');
    shadowCommandActions('python3 scripts/judge.py --n 3', repo, 's1', { dir });
    shadowCommandActions('python3 scripts/judge.py --n 4', repo, 's1', { dir });
    shadowCommandActions('git status', repo, 's2', { dir });

    const [first, second, third] = rows();
    expect(first).toMatchObject({ sessionId: 's1', cwd: repo, command: 'python3 scripts/judge.py --n 3' });
    expect(first.actions).toEqual([{ action: 'spend', why: 'file:judge.py' }]);
    expect(first.files).toHaveLength(1);
    expect(first.files[0].path).toBe(join(repo, 'scripts/judge.py'));
    expect(second.files[0].sha).toBe(first.files[0].sha);
    expect(third).toMatchObject({ sessionId: 's2', actions: [], files: [] });

    const blobs = readdirSync(join(dir, 'action-shadow'));
    expect(blobs).toEqual([first.files[0].sha]);
    const blob = join(dir, 'action-shadow', blobs[0]);
    expect(readFileSync(blob, 'utf8')).toContain('import anthropic');
    expect(statSync(blob).mode & 0o077).toBe(0);
    expect(statSync(join(dir, 'action-shadow.jsonl')).mode & 0o077).toBe(0);
  });

  it('keeps a script the command names even when the detector does not follow it', () => {
    writeFileSync(join(dir, 'action-shadow.on'), '');
    writeFileSync(join(repo, 'scripts/bench.mjs'), "const r = await fetch(process.env.LLM_URL);\n");
    const actions = shadowCommandActions('cd scripts && caffeinate node bench.mjs 40 > out.txt', repo, 's1', { dir });
    expect(actions).toEqual([]);
    const [row] = rows();
    expect(row.files.map((f) => f.path)).toEqual([join(repo, 'scripts/bench.mjs')]);
  });
});
