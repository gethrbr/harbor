/**
 * `harbor thread` places a Claude Code compaction (`/compact`) among the chat's events, so the
 * Threads page keeps its quiet line after the run ends. Scratch folders only: HARBOR_HOME and
 * CLAUDE_CONFIG_DIR point at temp dirs (and `_isolate-home.ts` moves HOME first).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderThread, runThread } from '../commands/thread.js';
import { compactionsFromLines } from '../commands/thread-compactions.js';

const T = (minute: number): string => `2026-12-10T09:${String(minute).padStart(2, '0')}:00.000Z`;

const user = (content: unknown, minute: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'user',
  sessionId: 's1',
  timestamp: T(minute),
  message: { role: 'user', content },
  ...extra,
});

const agent = (said: string, minute: number): Record<string, unknown> => ({
  type: 'assistant',
  sessionId: 's1',
  timestamp: T(minute),
  message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: said }] },
});

const boundary = (minute: number, trigger: 'manual' | 'auto'): Record<string, unknown> => ({
  type: 'system',
  subtype: 'compact_boundary',
  content: 'Conversation compacted',
  timestamp: T(minute),
  compactMetadata: { trigger, preTokens: 84000 },
});

const summary = (minute: number): Record<string, unknown> =>
  user('This session is being continued from a previous conversation.', minute, { isCompactSummary: true, isVisibleInTranscriptOnly: true });

const typed = (args: string, minute: number): Record<string, unknown> =>
  user(`<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>${args}</command-args>`, minute);

const stdout = (text: string, minute: number): Record<string, unknown> => user(`<local-command-stdout>${text}</local-command-stdout>`, minute);

const read = (rows: readonly unknown[]): ReturnType<typeof compactionsFromLines> =>
  compactionsFromLines(rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))));

describe('compactions in a Claude Code transcript', () => {
  it('reads a /compact with its words and what Claude Code said back, colour codes and key hint taken off', async () => {
    const rows = [
      user('fix the cart', 0),
      agent('Fixed.', 1),
      boundary(2, 'manual'),
      summary(2),
      typed('keep the API notes', 2),
      stdout('\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m', 2),
      user('now the tests', 3),
    ];
    expect(await read(rows)).toMatchObject([{ kind: 'compacted', at: T(2), command: '/compact keep the API notes', said: 'Compacted' }]);
  });

  it('reads the command lines when they come before the boundary', async () => {
    const rows = [user('hi', 0), typed('', 1), stdout('Compacted. 42K tokens freed.', 1), boundary(2, 'manual'), summary(2)];
    expect(await read(rows)).toMatchObject([{ kind: 'compacted', at: T(2), command: '/compact', said: 'Compacted. 42K tokens freed.' }]);
  });

  it('says /compact for a manual boundary with no command line, and no command when the agent compacted on its own', async () => {
    const rows = ['not json {', boundary(1, 'manual'), summary(1), user('go on', 2), boundary(5, 'auto'), summary(5)];
    expect(await read(rows)).toMatchObject([
      { kind: 'compacted', at: T(1), command: '/compact', said: '' },
      { kind: 'compacted', at: T(5), command: null, said: '' },
    ]);
  });

  it('leaves out a /compact that never compacted, and another command\'s output', async () => {
    const rows = [
      typed('', 1),
      stdout('Not enough messages to compact.', 1),
      user('ok then', 2),
      boundary(3, 'manual'),
      user('<command-name>/context</command-name>', 3),
      stdout('Context: 12%', 3),
      { ...boundary(4, 'manual'), isSidechain: true },
    ];
    expect(await read(rows)).toMatchObject([{ kind: 'compacted', at: T(3), command: '/compact', said: '' }]);
  });
});

describe('what a compaction dropped', () => {
  const todo = (minute: number, todos: Array<{ content: string; status: string }>): Record<string, unknown> => ({
    type: 'assistant',
    sessionId: 's1',
    timestamp: T(minute),
    message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'tool_use', id: `t${minute}`, name: 'TodoWrite', input: { todos: todos.map((t) => ({ ...t, activeForm: t.content })) } }] },
  });
  const edit = (minute: number, path: string): Record<string, unknown> => ({
    type: 'assistant',
    sessionId: 's1',
    timestamp: T(minute),
    message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'tool_use', id: `e${minute}`, name: 'Edit', input: { file_path: path, old_string: 'a', new_string: 'b' } }] },
  });

  it('each compaction keeps the plan, files and asks the chat held when it happened', async () => {
    const rows = [
      user('fix the receipt copy on the local edition', 0),
      todo(1, [
        { content: 'Find where the receipt line comes from', status: 'completed' },
        { content: 'Check the receipt in the real app', status: 'pending' },
      ]),
      edit(2, '/work/shop/src/receipt.tsx'),
      edit(3, '/work/shop/src/receipt.tsx'),
      user('and the test too', 4),
      boundary(5, 'auto'),
      summary(5),
      edit(6, '/work/shop/src/receipt.test.tsx'),
      user('ship it', 7),
      boundary(8, 'manual'),
    ];
    const [first, second] = await read(rows);
    expect(first?.kept).toEqual({
      plan: [
        { text: 'Find where the receipt line comes from', done: true },
        { text: 'Check the receipt in the real app', done: false },
      ],
      files: 1,
      asks: 2,
    });
    expect(second?.kept).toMatchObject({ files: 2, asks: 3 });
  });

  it('keeps nothing when the chat held nothing yet', async () => {
    const [only] = await read([boundary(1, 'auto'), summary(1)]);
    expect(only?.kept).toEqual({ plan: null, files: 0, asks: 0 });
  });
});

describe('a thread with a compaction', () => {
  let home: string;
  let claude: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harbor-compact-'));
    claude = mkdtempSync(join(tmpdir(), 'harbor-compact-claude-'));
    vi.stubEnv('HARBOR_HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    vi.stubEnv('CODEX_HOME', join(home, 'codex'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  });

  it('carries it among the events, in time order with Harbor\'s, and the chat keeps only the words', async () => {
    const dir = join(claude, 'projects', '-work-shop');
    mkdirSync(dir, { recursive: true });
    const rows = [user('fix the cart', 0), agent('Fixed.', 1), boundary(2, 'manual'), summary(2), typed('', 2), stdout('Compacted', 2), user('now the tests', 3)];
    writeFileSync(join(dir, 's1.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    writeFileSync(
      join(home, 'recall-outcomes.jsonl'),
      [
        { at: T(0), sessionId: 's1', outcome: 'delivered' },
        { at: T(3), sessionId: 's1', outcome: 'redelivered-after-compact' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n'
    );
    const result = await runThread('s1', { learnings: async () => [] });
    expect(result.thread.messages.map((message) => message.text)).toEqual(['fix the cart', 'Fixed.', 'now the tests']);
    expect(result.thread.events).toMatchObject([
      { kind: 'start', at: T(0) },
      { kind: 'compacted', at: T(2), command: '/compact', said: 'Compacted' },
      { kind: 'afterCompact', at: T(3) },
    ]);
    expect(renderThread(result)).toContain('  - The chat was compacted (/compact)');
  });

  it("carries the agent's last plan, and what each compaction dropped", async () => {
    const dir = join(claude, 'projects', '-work-shop');
    mkdirSync(dir, { recursive: true });
    const plan = (minute: number, status: string): Record<string, unknown> => ({
      type: 'assistant',
      sessionId: 's1',
      timestamp: T(minute),
      message: {
        role: 'assistant',
        model: 'claude-opus',
        content: [{ type: 'tool_use', id: `p${minute}`, name: 'TodoWrite', input: { todos: [{ content: 'Sign the build', status, activeForm: 'Signing' }, { content: 'Notarize it', status: 'pending', activeForm: 'Notarizing' }] } }],
      },
    });
    const rows = [user('release the app', 0), plan(1, 'in_progress'), boundary(2, 'auto'), summary(2), plan(3, 'completed'), user('go on', 4)];
    writeFileSync(join(dir, 's1.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const result = await runThread('s1', { learnings: async () => [] });
    expect(result.thread.plan).toEqual([
      { text: 'Sign the build', done: true },
      { text: 'Notarize it', done: false },
    ]);
    expect(result.thread.events).toEqual([
      {
        kind: 'compacted',
        at: T(2),
        command: null,
        said: '',
        kept: {
          plan: [
            { text: 'Sign the build', done: false },
            { text: 'Notarize it', done: false },
          ],
          files: 0,
          asks: 1,
        },
      },
    ]);
  });
});
