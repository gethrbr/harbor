// OpenCode's session database, read in its three layouts, from fixture files
// built here with node:sqlite in a scratch folder.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { callsOfTool, readOpenCodeHistory } from '../opencode-sessions.js';
import { readHistory, type PastCall } from '../transcripts.js';

interface Db {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

let dir: string;
let Sqlite: (new (path: string) => Db) | null = null;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-opencode-db-'));
  try {
    Sqlite = ((await import('node:sqlite')) as unknown as { DatabaseSync: new (path: string) => Db }).DatabaseSync;
  } catch {
    Sqlite = null;
  }
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const T = 1_765_000_000_000;

function v2(file: string, partRows: boolean): void {
  const db = new Sqlite!(file);
  db.exec(`CREATE TABLE session_v2 (id text PRIMARY KEY, directory text NOT NULL, parent_id text, time_updated integer NOT NULL);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, data text NOT NULL);`);
  if (partRows) db.exec('CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, data text NOT NULL);');
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, NULL, ?)').run('ses_1', '/repo', T);
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, NULL, ?)').run('ses_old', '/repo', T - 10_000_000);
  const parts = [
    { type: 'text', text: 'Running it.' },
    { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'git push --force' } } },
    { type: 'tool', id: 'c2', name: 'edit', state: { status: 'completed', input: { path: 'src/a.ts', oldString: 'a', newString: 'b' } } },
    { type: 'tool', id: 'c3', name: 'github_create_issue', state: { status: 'completed', input: {} } },
    { type: 'tool', id: 'c4', name: 'skill', state: { status: 'completed', input: { id: 'release-notes' } } },
    { type: 'tool', id: 'c5', name: 'patch', state: { status: 'completed', input: { patchText: '*** Begin Patch\n*** Add File: b.ts\n+x\n*** End Patch' } } },
  ];
  const message = { time: { created: T }, tokens: { input: 1200, output: 30, cache: { read: 0, write: 0 } }, content: partRows ? [] : parts };
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('m1', 'ses_1', 'user', 1, T, JSON.stringify({ text: 'push it' }));
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('m2', 'ses_1', 'assistant', 2, T, JSON.stringify(message));
  if (partRows) {
    parts.forEach((part, ordinal) =>
      db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run('m2', 'ses_1', ordinal, part.type, JSON.stringify(part))
    );
  }
  db.close();
}

const sqliteOnly = (): boolean => Sqlite !== null;

describe('readOpenCodeHistory', () => {
  for (const partRows of [true, false]) {
    it(`reads 2.x ${partRows ? 'with part rows' : 'with content in the message'}`, async () => {
      if (!sqliteOnly()) return;
      const file = join(dir, `v2-${partRows}.db`);
      v2(file, partRows);
      const read = await readOpenCodeHistory(file, T - 1000, ['github']);
      expect(read.unavailable).toBeUndefined();
      expect(read.sessions).toBe(1);
      expect(read.calls).toEqual([
        { kind: 'command', command: 'git push --force', cwd: '/repo', session: 'ses_1', id: 'c1', at: T },
        { kind: 'file', tool: 'Edit', path: '/repo/src/a.ts', cwd: '/repo', session: 'ses_1', id: 'c2', at: T },
        { kind: 'mcp', tool: 'mcp__github__create_issue', session: 'ses_1', id: 'c3', at: T },
        { kind: 'file', tool: 'Edit', path: '/repo/b.ts', cwd: '/repo', session: 'ses_1', id: 'c5', at: T },
      ]);
      expect(read.skillUses).toEqual([{ name: 'release-notes', id: 'c4', cwd: '/repo', at: T }]);
      expect(read.turns).toEqual([{ id: 'm2', cwd: '/repo', at: T }]);
    });
  }

  it('reads 1.x message and part rows', async () => {
    if (!sqliteOnly()) return;
    const file = join(dir, 'v1.db');
    const db = new Sqlite!(file);
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, directory text NOT NULL, time_updated integer NOT NULL);
      CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, data text NOT NULL);
      CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL);`);
    db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('s1', '/r1', T);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('a1', 's1', T, JSON.stringify({ role: 'assistant', tokens: { input: 5, cache: { read: 0, write: 0 } } }));
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('u1', 's1', T, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p1', 'a1', 's1', JSON.stringify({ type: 'tool', tool: 'bash', callID: 'k1', state: { input: { command: 'rm -rf /' } } }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p2', 'a1', 's1', JSON.stringify({ type: 'tool', tool: 'write', callID: 'k2', state: { input: { filePath: '/r1/x.md', content: '' } } }));
    db.close();
    const read = await readOpenCodeHistory(file, T - 1);
    expect(read.calls).toEqual([
      { kind: 'command', command: 'rm -rf /', cwd: '/r1', session: 's1', id: 'k1', at: T },
      { kind: 'file', tool: 'Write', path: '/r1/x.md', cwd: '/r1', session: 's1', id: 'k2', at: T },
    ]);
    expect(read.turns).toHaveLength(1);
  });

  it('says why when there is nothing to read', async () => {
    expect((await readOpenCodeHistory(join(dir, 'missing.db'), 0)).unavailable).toBe('no-db');
    expect((await readOpenCodeHistory(':memory:', 0)).unavailable).toBe('no-db');
    if (!sqliteOnly()) return;
    const file = join(dir, 'other.db');
    const db = new Sqlite!(file);
    db.exec('CREATE TABLE unrelated (x integer);');
    db.close();
    expect(await readOpenCodeHistory(file, 0)).toMatchObject({ sessions: 0, calls: [] });
  });
});

describe('readHistory with OpenCode', () => {
  it('hands on OpenCode calls once each, counted per session', async () => {
    if (!sqliteOnly()) return;
    const file = join(dir, 'history.db');
    v2(file, true);
    const empty = join(dir, 'no-transcripts');
    const calls: PastCall[] = [];
    const read = await readHistory(T - 1000, (call) => calls.push(call), {
      claude: empty,
      codex: empty,
      cursor: empty,
      opencodeDb: file,
      opencodeServers: ['github'],
    });
    expect(read.files).toEqual({ claude: 0, codex: 0, cursor: 0, gemini: 0, opencode: 1 });
    expect(calls.map((call) => call.kind)).toEqual(['command', 'file', 'mcp', 'file']);
    expect(calls.every((call) => call.vendor === 'opencode')).toBe(true);
  });
});

describe('callsOfTool', () => {
  it('reads Windows paths as absolute', () => {
    const base = { cwd: 'C:\\repo', session: 's', id: null };
    const [call] = callsOfTool('read', { path: 'C:\\repo\\a.ts' }, base, []);
    expect(call).toMatchObject({ kind: 'file', path: 'C:\\repo\\a.ts' });
  });

  it('skips built-in tools it has no guardrail family for', () => {
    expect(callsOfTool('todowrite', {}, { cwd: null, session: 's', id: null }, ['harbor'])).toEqual([]);
  });
});
