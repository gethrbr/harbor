// OpenCode's sessions on a Node without `node:sqlite`: OpenCode's own CLI is asked
// (`opencode session list --format json`, then `opencode session export <id>`, or 1.x's
// `opencode export <id>`). The runner is a fake; no OpenCode is started.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAX_CLI_FOLDERS, readOpenCodeHistory, type OpenCodeRunner } from '../opencode-sessions.js';

const SINCE = Date.parse('2026-12-01T00:00:00.000Z');
const NOW = Date.parse('2026-12-08T10:00:00.000Z');
let dir: string;
let db: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-opencode-cli-'));
  db = join(dir, 'opencode.db');
  // The database is there (OpenCode is used here); only this Node cannot open it.
  writeFileSync(db, '');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A 2.x export: `content[]` on the assistant message, the folder under `location`. */
const V2 = {
  info: { id: 'ses_v2', location: { directory: '/code/app' } },
  messages: [
    { id: 'm1', type: 'user', time: { created: NOW } },
    {
      id: 'm2',
      type: 'assistant',
      time: { created: NOW },
      tokens: { input: 10 },
      content: [
        { type: 'tool', id: 'p1', name: 'shell', state: { input: { command: 'git push --force' } } },
        { type: 'tool', id: 'p2', name: 'github_merge_pull_request', state: { input: {} } },
        { type: 'tool', id: 'p3', name: 'skill', state: { input: { name: 'deploy' } } },
        { type: 'text', text: 'done' },
      ],
    },
  ],
};

/** A 1.x export: `{info, parts}` per message, the folder on the session. */
const V1 = {
  info: { id: 'ses_v1', directory: '/code/app' },
  messages: [
    {
      info: { id: 'm9', role: 'assistant', time: { created: NOW } },
      parts: [{ type: 'tool', tool: 'bash', callID: 'c9', state: { input: { command: 'rm -rf dist' } } }],
    },
  ],
};

function runner(answers: Record<string, string | null>, asked: string[][] = []): OpenCodeRunner {
  return async (args, cwd) => {
    asked.push([cwd, ...args]);
    return answers[args.join(' ')] ?? null;
  };
}

describe('OpenCode, asked through its own CLI', () => {
  it('lists each folder\'s sessions and reads every export, in either line\'s shape', async () => {
    const asked: string[][] = [];
    const run = runner(
      {
        'session list --format json': JSON.stringify([
          { id: 'ses_v2', updated: NOW, directory: '/code/app' },
          { id: 'ses_v1', updated: NOW },
          { id: 'ses_old', updated: Date.parse('2026-10-01T00:00:00.000Z') },
          { id: 'bad id; rm -rf ~', updated: NOW },
        ]),
        'session export ses_v2': JSON.stringify(V2),
        // 1.x has no `session export`: the second spelling answers.
        'export ses_v1': JSON.stringify(V1),
      },
      asked
    );
    const history = await readOpenCodeHistory(db, SINCE, ['github'], { sqlite: false, folders: ['/code/app'], run });
    expect(history.unavailable).toBeUndefined();
    expect(history.sessions).toBe(2);
    expect(history.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'command', command: 'git push --force', cwd: '/code/app', session: 'ses_v2' }),
        expect.objectContaining({ kind: 'mcp', tool: 'mcp__github__merge_pull_request' }),
        expect.objectContaining({ kind: 'command', command: 'rm -rf dist', session: 'ses_v1' }),
      ])
    );
    expect(history.skillUses).toEqual([expect.objectContaining({ name: 'deploy', cwd: '/code/app' })]);
    expect(history.turns).toHaveLength(1);
    // An old session and an id that is not one are never exported.
    expect(asked.some((call) => call.includes('ses_old'))).toBe(false);
    expect(asked.some((call) => call.some((arg) => arg.includes('rm -rf ~')))).toBe(false);
  });

  it('asks each folder once, at most MAX_CLI_FOLDERS of them', async () => {
    const asked: string[][] = [];
    const folders = Array.from({ length: MAX_CLI_FOLDERS + 5 }, (_, i) => `/code/r${i}`);
    await readOpenCodeHistory(db, SINCE, [], { sqlite: false, folders: [...folders, folders[0]!], run: runner({}, asked) });
    expect(asked).toHaveLength(MAX_CLI_FOLDERS);
  });

  it('says no-sqlite when there is no folder to ask, or OpenCode never answers', async () => {
    expect((await readOpenCodeHistory(db, SINCE, [], { sqlite: false })).unavailable).toBe('no-sqlite');
    const silent = await readOpenCodeHistory(db, SINCE, [], { sqlite: false, folders: ['/code/app'], run: runner({}) });
    expect(silent.unavailable).toBe('no-sqlite');
  });

  it('counts a folder whose list is empty as answered, with nothing read', async () => {
    const history = await readOpenCodeHistory(db, SINCE, [], {
      sqlite: false,
      folders: ['/code/app'],
      run: runner({ 'session list --format json': '[]' }),
    });
    expect(history.unavailable).toBeUndefined();
    expect(history.sessions).toBe(0);
  });

  it('never asks when there is no database: OpenCode was never used here', async () => {
    const asked: string[][] = [];
    const history = await readOpenCodeHistory(join(dir, 'missing.db'), SINCE, [], { sqlite: false, folders: ['/x'], run: runner({}, asked) });
    expect(history.unavailable).toBe('no-db');
    expect(asked).toHaveLength(0);
  });
});
