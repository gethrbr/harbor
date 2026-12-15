/**
 * `harbor thread <id>`: one thread's whole chat. A Claude Code session is read
 * from its own transcript; any other agent from the handoff snapshot. Every test
 * runs in scratch folders (`_isolate-home.ts` moves HOME first, and each test
 * points HARBOR_HOME, CLAUDE_CONFIG_DIR and CODEX_HOME at its own), never the
 * person's own. A Codex session is read from its own rollout too.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  THREAD_MESSAGES_MAX,
  THREAD_TEXT_MAX,
  chatFromCodexLines,
  chatFromLines,
  eventsFromLog,
  renderThread,
  runThread,
  validThreadId,
} from '../commands/thread.js';
import { listSessionLearnings, type SessionLearning } from '../console-api.js';
import type { Endpoints } from '../endpoints.js';
import { main } from '../index.js';

let home: string;
let claude: string;
let codex: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-thread-'));
  claude = mkdtempSync(join(tmpdir(), 'harbor-thread-claude-'));
  codex = mkdtempSync(join(tmpdir(), 'harbor-thread-codex-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('CODEX_HOME', codex);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(claude, { recursive: true, force: true });
  rmSync(codex, { recursive: true, force: true });
});

const T = (minute: number): string => `2026-12-10T09:${String(minute).padStart(2, '0')}:00.000Z`;

const user = (text: unknown, minute: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'user',
  sessionId: 's1',
  timestamp: T(minute),
  message: { role: 'user', content: text },
  ...extra,
});

const assistant = (content: unknown[], minute: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'assistant',
  sessionId: 's1',
  timestamp: T(minute),
  message: { role: 'assistant', model: 'claude-opus', content },
  ...extra,
});

const text = (value: string): Record<string, unknown> => ({ type: 'text', text: value });

/** A Claude Code session as its transcript holds it: typed prompts among everything else. */
const FIXTURE: readonly unknown[] = [
  { type: 'summary', summary: 'Cart work' },
  user('fix the cart', 0),
  user('<system-reminder>The date is today.</system-reminder>', 0, { isMeta: true }),
  assistant([{ type: 'thinking', thinking: 'Where is the cart?' }], 1),
  assistant([text('Looking at the cart first.')], 1),
  assistant([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'cart.ts' } }], 1),
  user([{ type: 'tool_result', tool_use_id: 't1', content: 'export const cart = 1;' }], 2),
  assistant([text('Found it: the total skips tax.'), { type: 'tool_use', id: 't2', name: 'Edit', input: {} }], 2),
  user([{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }], 3),
  assistant([text('Fixed.')], 3),
  'not json {',
  user('<command-name>/clear</command-name>', 4),
  user('<local-command-stdout>Cleared</local-command-stdout>', 4),
  user('<bash-input>npm test</bash-input>', 4),
  user('<task-notification><task-id>b1</task-id></task-notification>', 4),
  user('[Request interrupted by user]', 4),
  user('Summary of the earlier chat', 4, { isCompactSummary: true }),
  user('a subagent prompt', 4, { isSidechain: true }),
  assistant([text('a subagent reply')], 4, { isSidechain: true }),
  assistant([text('No response requested.')], 4, { message: { model: '<synthetic>', content: [text('No response requested.')] } }),
  { type: 'api-request-blob', message: { content: [text('a request copy')] } },
  user([text('now the tests'), text('<system-reminder>hook note</system-reminder>'), { type: 'image', source: {} }], 5),
  assistant([text('All 12 green.')], 6),
];

function writeTranscript(id: string, rows: readonly unknown[], folder = '-work-shop'): string {
  const dir = join(claude, 'projects', folder);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n');
  return file;
}

function writeSnapshot(vendor: string, id: string, fields: Record<string, unknown> = {}): void {
  mkdirSync(join(home, 'handoff'), { recursive: true });
  writeFileSync(
    join(home, 'handoff', `snap-${vendor}-${id}.json`),
    JSON.stringify({
      v: 1,
      vendor,
      sessionId: id,
      originUrl: null,
      cwd: '/work/shop',
      branch: 'main',
      transcriptPath: null,
      prompts: [{ at: T(0), text: 'fix the cart' }],
      lastReply: 'Fixed.',
      at: T(3),
      ...fields,
    })
  );
}

function writeLog(rows: readonly unknown[]): void {
  writeFileSync(
    join(home, 'recall-outcomes.jsonl'),
    rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n'
  );
}

describe('reading a Claude Code transcript', () => {
  it('keeps what the person typed, what the agent said and the tools it used between, and nothing else', async () => {
    const { messages, truncated } = await chatFromLines(FIXTURE.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))));
    expect(messages).toEqual([
      { role: 'user', text: 'fix the cart', at: T(0) },
      {
        role: 'agent',
        text: 'Looking at the cart first.\n\nFound it: the total skips tax.\n\nFixed.',
        at: T(1),
        steps: [
          { name: 'Read', detail: 'cart.ts', offset: 'Looking at the cart first.'.length },
          { name: 'Edit', detail: '', offset: 'Looking at the cart first.\n\nFound it: the total skips tax.'.length },
        ],
      },
      { role: 'user', text: 'now the tests', at: T(5) },
      { role: 'agent', text: 'All 12 green.', at: T(6) },
    ]);
    expect(truncated).toBe(false);
  });

  it('places every tool of a long turn between its paragraphs, Claude Code 2.1 writing one block per line', async () => {
    // The shape of a long finished turn: thinking, tool calls and words each on a line of
    // their own, tools before the first words, several in a row, MCP tools, and the
    // request copies and attachments Claude Code writes between them.
    const call = (id: string, name: string, input: Record<string, unknown>, minute: number): Record<string, unknown> =>
      assistant([{ type: 'tool_use', id, name, input }], minute);
    const result = (id: string, minute: number): Record<string, unknown> => user([{ type: 'tool_result', tool_use_id: id, content: 'ok' }], minute);
    const rows = [
      user('do the list', 0),
      { type: 'attachment', attachment: { type: 'hook_success' } },
      assistant([{ type: 'thinking', thinking: 'plan' }], 1),
      call('a', 'mcp__tracker__next_items', { limit: 5 }, 1),
      result('a', 1),
      { type: 'api-request-blob', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'mcp__tracker__next_items', input: {} }] } },
      assistant([text('Pulling the five items.')], 2),
      call('b', 'Bash', { command: 'git worktree add ../wt' }, 2),
      result('b', 2),
      call('c', 'Read', { file_path: '/work/shop/a.md' }, 3),
      call('d', 'Edit', { file_path: '/work/shop/a.md' }, 3),
      result('c', 3),
      result('d', 3),
      assistant([text('Both edits are done.')], 4),
      call('e', 'Agent', { description: 'Check the links', prompt: 'check' }, 4),
      result('e', 5),
      call('f', 'WebFetch', { url: 'https://example.com/a' }, 5),
      result('f', 5),
      assistant([text('Merged.')], 6),
      call('g', 'Bash', { command: 'git worktree remove ../wt' }, 6),
      result('g', 6),
      { type: 'system', subtype: 'stop_hook_summary' },
    ].map((row) => JSON.stringify(row));
    const { messages } = await chatFromLines(rows);
    expect(messages).toHaveLength(2);
    const reply = messages[1];
    expect(reply?.text).toBe('Pulling the five items.\n\nBoth edits are done.\n\nMerged.');
    const at = (words: string): number => (reply?.text.indexOf(words) ?? 0) + words.length;
    expect(reply?.steps).toEqual([
      // Called before the first words: drawn at their head.
      { name: 'mcp__tracker__next_items', detail: '', offset: 0 },
      { name: 'Bash', detail: 'git worktree add ../wt', offset: at('Pulling the five items.') },
      { name: 'Read', detail: '/work/shop/a.md', offset: at('Pulling the five items.') },
      { name: 'Edit', detail: '/work/shop/a.md', offset: at('Pulling the five items.') },
      { name: 'Agent', detail: 'Check the links', offset: at('Both edits are done.') },
      { name: 'WebFetch', detail: 'https://example.com/a', offset: at('Both edits are done.') },
      { name: 'Bash', detail: 'git worktree remove ../wt', offset: at('Merged.') },
    ]);
  });

  it('gives a turn of tools and no words no message, and the next turn none of its tools', async () => {
    const rows = [
      user('look', 0),
      assistant([{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'x.ts' } }], 1),
      user('[Request interrupted by user for tool use]', 2),
      user('try again', 3),
      assistant([text('Done.')], 4),
    ].map((row) => JSON.stringify(row));
    expect((await chatFromLines(rows)).messages).toEqual([
      { role: 'user', text: 'look', at: T(0) },
      { role: 'user', text: 'try again', at: T(3) },
      { role: 'agent', text: 'Done.', at: T(4) },
    ]);
  });

  it('shows a message sent while the agent worked as the person\'s, at its time, marked', async () => {
    // Claude Code 2.1.337 folds it into the running turn as a queued_command attachment.
    const folded = (prompt: unknown, minute: number, attachment: Record<string, unknown> = {}): Record<string, unknown> => ({
      type: 'attachment',
      uuid: `a${minute}`,
      sessionId: 's1',
      timestamp: T(minute),
      attachment: { type: 'queued_command', prompt, source_uuid: `q${minute}`, ...attachment },
    });
    const rows = [
      user('fix the cart', 0),
      assistant([text('Looking.')], 1),
      folded('use the grid, not flex', 2),
      assistant([text('Switching to the grid.')], 3),
      folded([text('and keep the gap')], 4, { origin: { kind: 'human' }, commandMode: 'prompt' }),
      // Claude Code's own queue, never typed: a task finishing, a peer, an intent carried forward.
      folded('<task-notification>done</task-notification>', 5, { commandMode: 'task-notification' }),
      folded('from the other session', 5, { origin: { kind: 'peer' } }),
      folded('carried', 5, { isMeta: true }),
      { ...folded('a subagent', 5), isSidechain: true },
      assistant([text('Done.')], 6),
    ].map((row) => JSON.stringify(row));
    expect((await chatFromLines(rows)).messages).toEqual([
      { role: 'user', text: 'fix the cart', at: T(0) },
      { role: 'agent', text: 'Looking.', at: T(1) },
      { role: 'user', text: 'use the grid, not flex', at: T(2), steered: true },
      { role: 'agent', text: 'Switching to the grid.', at: T(3) },
      { role: 'user', text: 'and keep the gap', at: T(4), steered: true },
      { role: 'agent', text: 'Done.', at: T(6) },
    ]);
  });

  it('shows a folded message once when Claude Code also wrote it as a line of its own', async () => {
    const folded = { type: 'attachment', timestamp: T(2), attachment: { type: 'queued_command', prompt: 'use the grid' } };
    const rows = [user('fix it', 0), assistant([text('Looking.')], 1), folded, user('use the grid', 2), assistant([text('Ok.')], 3)];
    expect((await chatFromLines(rows.map((row) => JSON.stringify(row)))).messages).toEqual([
      { role: 'user', text: 'fix it', at: T(0) },
      { role: 'agent', text: 'Looking.', at: T(1) },
      { role: 'user', text: 'use the grid', at: T(2), steered: true },
      { role: 'agent', text: 'Ok.', at: T(3) },
    ]);
  });

  it('takes a typed prompt off a system note appended to it', async () => {
    const row = JSON.stringify(user('deploy it\n<system-reminder>a hook said this</system-reminder>', 0));
    expect((await chatFromLines([row])).messages).toEqual([{ role: 'user', text: 'deploy it', at: T(0) }]);
  });

  it('gives a line with no readable time a null time', async () => {
    const row = JSON.stringify({ ...user('hi', 0), timestamp: 'later' });
    expect((await chatFromLines([row])).messages).toEqual([{ role: 'user', text: 'hi', at: null }]);
  });

  it('keeps the newest messages and says older ones were left out', async () => {
    const rows: string[] = [];
    for (let i = 0; i < THREAD_MESSAGES_MAX + 50; i += 1) {
      rows.push(JSON.stringify(i % 2 === 0 ? user(`ask ${i}`, 0) : assistant([text(`reply ${i}`)], 0)));
    }
    const { messages, truncated } = await chatFromLines(rows);
    expect(messages).toHaveLength(THREAD_MESSAGES_MAX);
    expect(messages[0]?.text).toBe('ask 50');
    expect(messages[messages.length - 1]?.text).toBe(`reply ${THREAD_MESSAGES_MAX + 49}`);
    expect(truncated).toBe(true);
  });

  it('cuts a very long message, a joined one too', async () => {
    const half = 'x'.repeat(THREAD_TEXT_MAX / 2 + 10);
    const rows = [user('y'.repeat(THREAD_TEXT_MAX + 5), 0), assistant([text(half)], 1), assistant([text(half)], 1)].map((row) =>
      JSON.stringify(row)
    );
    const { messages, truncated } = await chatFromLines(rows);
    expect(messages.map((m) => m.text.length)).toEqual([THREAD_TEXT_MAX, THREAD_TEXT_MAX]);
    expect(truncated).toBe(true);
  });

  it('keeps the end of a long agent reply, its conclusion, with its tools still in place', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => assistant([text(`step ${i} `.padEnd(500, 'x'))], 1));
    rows.splice(1, 0, assistant([{ type: 'tool_use', id: 'early', name: 'Read', input: { file_path: 'early.ts' } }], 1));
    rows.push(assistant([{ type: 'tool_use', id: 'late', name: 'Edit', input: { file_path: 'late.ts' } }], 1));
    rows.push(assistant([text('FINAL ANSWER: all done')], 1));
    const { messages, truncated } = await chatFromLines(rows.map((row) => JSON.stringify(row)));
    const reply = messages[messages.length - 1];
    expect(truncated).toBe(true);
    expect(reply?.text.length).toBe(THREAD_TEXT_MAX);
    expect(reply?.text.startsWith('…')).toBe(true);
    expect(reply?.text.endsWith('FINAL ANSWER: all done')).toBe(true);
    // The early tool went with the words cut away; the late one still sits before the answer.
    expect(reply?.steps?.map((step) => step.name)).toEqual(['Edit']);
    const late = reply?.steps?.[0]?.offset ?? -1;
    expect(reply?.text.slice(late)).toBe('\n\nFINAL ANSWER: all done');
  });
});

describe('the memory events', () => {
  it('are the session\'s start, update and after-compaction rows, oldest first', () => {
    const log = [
      { at: T(5), sessionId: 's1', outcome: 'delivered-delta' },
      { at: T(0), sessionId: 's1', outcome: 'delivered' },
      { at: T(1), sessionId: 's1', outcome: 'empty-bundle' },
      { at: T(2), sessionId: 's1', outcome: 'no-shift' },
      { at: T(3), sessionId: 's1', outcome: 'host-notice' },
      { at: T(4), sessionId: 's2', outcome: 'delivered' },
      { at: 'soon', sessionId: 's1', outcome: 'delivered' },
      { at: T(9), sessionId: 's1', outcome: 'redelivered-after-compact' },
    ]
      .map((row) => JSON.stringify(row))
      .concat('{"torn')
      .join('\n');
    expect(eventsFromLog(log, 's1')).toEqual([
      { kind: 'start', at: T(0) },
      { kind: 'update', at: T(5) },
      { kind: 'afterCompact', at: T(9) },
    ]);
  });
});

describe('one thread', () => {
  it('reads a Claude Code session from its transcript, with its events', async () => {
    writeTranscript('s1', FIXTURE);
    writeLog([
      { at: T(0), sessionId: 's1', outcome: 'delivered' },
      { at: T(5), sessionId: 's1', outcome: 'delivered-delta' },
    ]);
    const { ok, thread } = await runThread('s1');
    expect(ok).toBe(true);
    expect(thread).toMatchObject({ id: 's1', vendor: 'claude', source: 'transcript', truncated: false });
    expect(thread.messages.map((m) => m.role)).toEqual(['user', 'agent', 'user', 'agent']);
    expect(thread.events).toEqual([
      { kind: 'start', at: T(0) },
      { kind: 'update', at: T(5) },
    ]);
  });

  it('reads the transcript the hook kept the path of', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'harbor-thread-kept-'));
    try {
      const file = join(elsewhere, 's1.jsonl');
      writeFileSync(file, `${JSON.stringify(user('from the kept path', 0))}\n`);
      writeSnapshot('claude', 's1', { transcriptPath: file });
      const { thread } = await runThread('s1');
      expect(thread.source).toBe('transcript');
      expect(thread.messages).toEqual([{ role: 'user', text: 'from the kept path', at: T(0) }]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('never reads a kept path that is not this session\'s file', async () => {
    const other = writeTranscript('other', [user('not this one', 0)]);
    writeSnapshot('claude', 's1', { transcriptPath: other });
    const { thread } = await runThread('s1');
    expect(thread.source).toBe('snapshot');
    expect(thread.messages.map((m) => m.text)).toEqual(['fix the cart', 'Fixed.']);
  });

  it('falls back to the snapshot for another agent, even with a Claude file of that id', async () => {
    writeTranscript('c1', FIXTURE);
    writeSnapshot('codex', 'c1', { prompts: [{ at: T(0), text: 'one' }, { at: T(2), text: 'two' }], lastReply: 'Done.', at: T(4) });
    const { thread } = await runThread('c1');
    expect(thread).toEqual({
      id: 'c1',
      vendor: 'codex',
      source: 'snapshot',
      messages: [
        { role: 'user', text: 'one', at: T(0) },
        { role: 'user', text: 'two', at: T(2) },
        { role: 'agent', text: 'Done.', at: T(4) },
      ],
      events: [],
      truncated: false,
      // Not asked (no endpoints given), and nothing in the guard's stop log.
      learned: null,
      blocked: [],
      // A snapshot holds no tool calls, so nobody can say which files the chat changed.
      sentBack: [],
      peers: [],
      edited: null,
      // Nor what its plan was.
      plan: null,
      // Nor how many tokens it used.
      usage: null,
      // Nor which how-tos it saved.
      howTos: null,
      // Nor which subagents it started.
      subagents: null,
      // Nor where it works now.
      workingIn: null,
      prs: null,
    });
  });

  it('gives the snapshot reply no time when the snapshot was last written for a prompt', async () => {
    writeSnapshot('gemini', 'g1', { prompts: [{ at: T(3), text: 'again' }], lastReply: 'Earlier reply.', at: T(3) });
    const { thread } = await runThread('g1');
    expect(thread.messages[1]).toEqual({ role: 'agent', text: 'Earlier reply.', at: null });
  });

  it('falls back to the snapshot when the Claude Code transcript is gone', async () => {
    writeSnapshot('claude', 's1');
    const { thread } = await runThread('s1');
    expect(thread).toMatchObject({ vendor: 'claude', source: 'snapshot' });
    expect(thread.messages).toEqual([
      { role: 'user', text: 'fix the cart', at: T(0) },
      { role: 'agent', text: 'Fixed.', at: T(3) },
    ]);
  });

  it('says plainly when there is no such thread, or the id is not one', async () => {
    await expect(runThread('nope')).rejects.toThrow('No thread nope on this machine. Run harbor threads to see the ones there are.');
    for (const bad of ['', '-x', '../s1', 'a/b', 'a\\b', '..', 'x'.repeat(121)]) {
      expect(validThreadId(bad)).toBe(false);
      await expect(runThread(bad)).rejects.toThrow(/not a thread id/);
    }
    expect(validThreadId('a4224a51-52a5-414b-af63-1ca6aad3429c')).toBe(true);
  });

  it('writes nothing where it reads', async () => {
    const file = writeTranscript('s1', FIXTURE);
    writeSnapshot('claude', 's1');
    writeLog([{ at: T(0), sessionId: 's1', outcome: 'delivered' }]);
    const before = [...readdirSync(home, { recursive: true }), ...readdirSync(claude, { recursive: true })].map(String).sort();
    const mtime = statSync(file).mtimeMs;
    await runThread('s1');
    expect([...readdirSync(home, { recursive: true }), ...readdirSync(claude, { recursive: true })].map(String).sort()).toEqual(before);
    expect(statSync(file).mtimeMs).toBe(mtime);
  });
});

describe('the command', () => {
  it('prints { ok, thread } for --json', async () => {
    writeTranscript('s1', FIXTURE);
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    expect(await main(['thread', 's1', '--json'])).toBe(0);
    const printed = JSON.parse(out.join('')) as { ok: boolean; thread: { source: string; messages: unknown[] } };
    expect(printed.ok).toBe(true);
    expect(printed.thread.source).toBe('transcript');
    expect(printed.thread.messages).toHaveLength(4);
  });

  it('fails with a plain sentence for an unknown id, and asks for the id when none is given', async () => {
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
    // Thrown to the program's handler, which prints the sentence alone and exits 1, as every verb's errors do.
    await expect(main(['thread', 'nope', '--json'])).rejects.toThrow('No thread nope on this machine.');
    expect(await main(['thread'])).toBe(1);
    expect(err.join('')).toContain('harbor thread <id> [--json]');
  });

  it('shows the chat with Harbor\'s events between the messages', () => {
    const textOut = renderThread({
      ok: true,
      thread: {
        id: 's1',
        vendor: 'claude',
        source: 'transcript',
        messages: [
          { role: 'user', text: 'fix the cart', at: T(0) },
          { role: 'agent', text: 'Fixed.', at: T(3) },
          { role: 'user', text: 'now the tests', at: T(5) },
        ],
        events: [
          { kind: 'start', at: T(0) },
          { kind: 'update', at: T(5) },
          { kind: 'afterCompact', at: T(9) },
        ],
        truncated: false,
        learned: null,
        blocked: [],
        sentBack: [],
        edited: null,
        usage: null,
        howTos: null,
        peers: [],
        subagents: null,
        workingIn: null,
        prs: null,
      },
    });
    expect(textOut.split('\n')).toEqual([
      'Thread s1 (claude), from its transcript.',
      '',
      '  - Harbor sent its rules and memories',
      'You    fix the cart',
      'Agent  Fixed.',
      '  - Harbor sent what changed',
      'You    now the tests',
      '  - Harbor sent them again after compaction',
    ]);
  });
});

describe('a chat Harbor carried into a message', () => {
  const FENCED = [
    '<carried_chat>',
    'This chat carries on from an earlier chat with you, "Cart". Here is that chat up to the point I am carrying on from:',
    '',
    '<earlier-chat>',
    'Me: always use pnpm',
    '</earlier-chat>',
    '',
    'Carry on from there. My next message follows this block.',
    '</carried_chat>',
    '',
    'now the tax',
  ].join('\n');

  it('keeps the message whole for the Threads page, which folds it', async () => {
    const line = JSON.stringify({ type: 'user', timestamp: T(0), message: { role: 'user', content: FENCED } });
    const { messages } = await chatFromLines([line]);
    expect(messages).toEqual([{ role: 'user', text: FENCED, at: T(0) }]);
  });

  it('shows the terminal a mark and the words, never the fence or the carried text', () => {
    const textOut = renderThread({
      ok: true,
      thread: {
        id: 's1',
        vendor: 'claude',
        source: 'transcript',
        messages: [
          { role: 'user', text: FENCED, at: T(0) },
          { role: 'agent', text: 'Done.', at: T(1) },
          { role: 'user', text: FENCED.slice(0, 40), at: T(2) },
        ],
        events: [],
        truncated: false,
        learned: null,
        blocked: [],
        sentBack: [],
        edited: null,
        usage: null,
        howTos: null,
        peers: [],
        subagents: null,
        workingIn: null,
        prs: null,
      },
    });
    expect(textOut.split('\n').slice(2)).toEqual([
      'You    (carried an earlier chat) now the tax',
      'Agent  Done.',
      'You    (an earlier chat, carried in by Harbor)',
    ]);
    expect(textOut).not.toMatch(/carried_chat|pnpm/);
  });
});

describe('what Harbor learned in the thread', () => {
  const learning = (over: Partial<SessionLearning>): SessionLearning => ({
    id: 'c1',
    shortId: 'lrn_0001',
    text: 'Use pnpm, never npm.',
    kind: 'CONVENTION',
    status: 'staged',
    createdAt: T(1),
    sessionId: 's1',
    said: null,
    recommendationId: null,
    rule: null,
    ...over,
  });

  beforeEach(() => {
    writeSnapshot('codex', 's1', {
      prompts: [
        { at: T(0), text: 'No,   use PNPM here, never npm. It is the lockfile we keep.' },
        { at: T(2), text: 'now the tests' },
        { at: T(4), text: 'and ship it' },
      ],
      lastReply: 'Shipped.',
      at: T(5),
    });
  });

  it('is an empty list when the session taught Harbor nothing', async () => {
    const asked: (readonly string[])[] = [];
    const { thread } = await runThread('s1', {
      learnings: async (ids) => {
        asked.push(ids);
        return [];
      },
    });
    expect(asked).toEqual([['s1']]);
    expect(thread.learned).toEqual([]);
  });

  it('places staged, live and dismissed learnings at the message they came from', async () => {
    const { thread } = await runThread('s1', {
      learnings: async () => [
        // Read from the first prompt's words, captured after the second was typed.
        learning({ id: 'from-words', said: 'no, use pnpm here, never npm. It is the lockfile', createdAt: T(3) }),
        // No words kept: the last prompt before it was captured.
        learning({ id: 'by-time', status: 'live', createdAt: T(3), rule: { type: 'convention', id: 'cv1' } }),
        // Words that are in no message: by time again.
        learning({ id: 'words-not-here', status: 'dismissed', said: 'something nobody typed here', createdAt: T(5) }),
        // Captured before anything in the chat.
        learning({ id: 'too-early', createdAt: '2026-12-10T08:00:00.000Z' }),
      ],
    });
    expect(thread.learned?.map((l) => [l.id, l.status, l.messageIndex])).toEqual([
      ['from-words', 'staged', 0],
      ['by-time', 'live', 1],
      ['words-not-here', 'dismissed', 2],
      ['too-early', 'staged', null],
    ]);
    expect(thread.learned?.[1]).toMatchObject({ rule: { type: 'convention', id: 'cv1' }, shortId: 'lrn_0001', text: 'Use pnpm, never npm.' });
  });

  it('is null when Harbor cannot say, and the chat still comes back', async () => {
    const { thread } = await runThread('s1', { learnings: async () => null });
    expect(thread.learned).toBeNull();
    expect(thread.messages).toHaveLength(4);
    const failing = await runThread('s1', {
      learnings: async () => {
        throw new Error('connection refused');
      },
    });
    expect(failing.thread.learned).toBeNull();
  });

  it('never waits on a slow Harbor: the chat comes back within the grace, and the next read gets the learnings', async () => {
    let dropped = false;
    // Harbor answers after 2 s, unless the read stops waiting first.
    const slow = (ids: readonly string[], signal?: AbortSignal) =>
      new Promise<readonly SessionLearning[]>((resolve, reject) => {
        const timer = setTimeout(() => resolve([learning({ id: 'late-one', sessionId: ids[0] ?? 's1' })]), 2000);
        signal?.addEventListener('abort', () => {
          dropped = true;
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    const started = performance.now();
    const fast = await runThread('s1', { learnings: slow });
    expect(performance.now() - started).toBeLessThan(300);
    expect(fast.thread.learned).toBeNull();
    expect(fast.thread.learnedLate).toBe(true);
    expect(fast.thread.messages).toHaveLength(4);
    // The request is dropped, so the process can end without waiting for it.
    expect(dropped).toBe(true);

    // The second read (`--wait-learned`) waits for the answer.
    const full = await runThread('s1', { learnings: slow, waitLearned: true });
    expect(full.thread.learned?.map((l) => l.id)).toEqual(['late-one']);
    expect(full.thread.learnedLate).toBeUndefined();
  }, 10_000);

  it('says nothing is late when Harbor answers within the grace', async () => {
    const quick = () => new Promise<readonly SessionLearning[]>((resolve) => setTimeout(() => resolve([]), 20));
    const { thread } = await runThread('s1', { learnings: quick });
    expect(thread.learned).toEqual([]);
    expect(thread.learnedLate).toBeUndefined();
  });

  it('asks nothing when this machine is not signed in', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const { thread } = await runThread('s1', { endpoints: { apiUrl: 'http://127.0.0.1:1/v1', webUrl: 'http://127.0.0.1:1' } as Endpoints });
      expect(thread.learned).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prints each learning and stop under the message it belongs to', () => {
    const textOut = renderThread({
      ok: true,
      thread: {
        id: 's1',
        vendor: 'codex',
        source: 'snapshot',
        messages: [
          { role: 'user', text: 'no, use pnpm', at: T(0) },
          { role: 'agent', text: 'Switched.', at: T(1) },
        ],
        events: [],
        truncated: false,
        learned: [{ ...learning({ status: 'live' }), messageIndex: 0 }, { ...learning({ id: 'c2', text: 'Loose one.' }), messageIndex: null }],
        blocked: [
          {
            at: T(1),
            outcome: 'denied',
            mode: 'block',
            via: 'command',
            subject: 'rm -rf src',
            ruleId: 'rm-recursive',
            rule: 'Deletes the folder and everything in it.',
            code: 'ab12',
            messageIndex: 0,
          },
        ],
        sentBack: [],
        edited: null,
        usage: null,
        howTos: null,
        peers: [],
        subagents: null,
        workingIn: null,
        prs: null,
      },
    });
    expect(textOut.split('\n')).toEqual([
      'Thread s1 (codex), from the prompts Harbor kept.',
      '',
      'You    no, use pnpm',
      '  - Harbor learned: Use pnpm, never npm. (live)',
      '  - Harbor stopped rm -rf src: Deletes the folder and everything in it.',
      'Agent  Switched.',
      '  - Harbor learned: Loose one. (waiting for review)',
    ]);
  });
});

describe('asking Harbor what a session taught it', () => {
  const session = { apiUrl: 'http://127.0.0.1:1/v1', token: 'tok', workspaceId: 'ws_1', webUrl: 'http://127.0.0.1:1' };

  it('asks the signed-in route for these sessions and keeps only rows it can read', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, auth: new Headers(init.headers).get('Authorization') });
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              { id: 'c1', shortId: null, text: 'Use pnpm.', kind: 'CONVENTION', status: 'live', createdAt: T(1), sessionId: 's1', said: 'use pnpm', recommendationId: 'r1', rule: { type: 'convention', id: 'cv1' } },
              { id: 'c2', text: 'No status.', createdAt: T(2), sessionId: 's1' },
              { id: 'c3', text: 'Odd status.', status: 'maybe', createdAt: T(2), sessionId: 's1' },
            ],
          }),
          { status: 200 }
        );
      })
    );
    try {
      const rows = await listSessionLearnings(session, ['s1', 's 2']);
      expect(calls).toEqual([
        { url: 'http://127.0.0.1:1/v1/workspaces/ws_1/context/session-learnings?sessionIds=s1%2Cs%202', auth: 'Bearer tok' },
      ]);
      expect(rows).toEqual([
        { id: 'c1', shortId: null, text: 'Use pnpm.', kind: 'CONVENTION', status: 'live', createdAt: T(1), sessionId: 's1', said: 'use pnpm', recommendationId: 'r1', rule: { type: 'convention', id: 'cv1' } },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// Codex rollouts. Every line here is invented, in the shape Codex writes them.
const CX = '01b00000-1111-7222-8333-944455556666';

const cxRow = (type: string, payload: Record<string, unknown>, minute: number): Record<string, unknown> => ({ timestamp: T(minute), type, payload });
const cxSaid = (role: 'user' | 'developer' | 'assistant', parts: readonly unknown[], minute: number): Record<string, unknown> =>
  cxRow('response_item', { type: 'message', role, content: parts.map((p) => (typeof p === 'string' ? { type: role === 'assistant' ? 'output_text' : 'input_text', text: p } : p)) }, minute);
const cxEvent = (payload: Record<string, unknown>, minute: number): Record<string, unknown> => cxRow('event_msg', payload, minute);

/** A chat started from the app: one prompt, Codex's preamble and answer, among everything else. */
const CX_NEW: readonly unknown[] = [
  cxRow('session_meta', { id: CX, cwd: '/work/shop', base_instructions: { text: 'You are Codex.' } }, 0),
  cxEvent({ type: 'task_started', turn_id: 't1' }, 0),
  cxSaid('developer', ['You are Codex, a coding agent.'], 0),
  cxSaid('developer', ['<permissions instructions>Ask before writing outside the repo.</permissions instructions>'], 0),
  cxSaid('user', ['# AGENTS.md instructions for /work/shop\n\n<INSTRUCTIONS>Use tabs.</INSTRUCTIONS>', '<environment_context>\n  <cwd>/work/shop</cwd>\n</environment_context>'], 0),
  cxRow('world_state', {}, 0),
  cxRow('turn_context', { cwd: '/work/shop' }, 0),
  cxEvent({ type: 'thread_settings_applied', thread_id: CX }, 0),
  cxSaid('user', ['add a dark mode toggle'], 1),
  cxEvent({ type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'add a dark mode toggle' }] } }, 1),
  cxSaid('developer', ['<prior_knowledge>\nUse the theme hook.\n</prior_knowledge>'], 1),
  cxRow('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Where is settings?' }] }, 2),
  cxSaid('assistant', ['I will look at the settings page first.'], 2),
  cxRow('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'c1' }, 2),
  cxRow('response_item', { type: 'function_call_output', call_id: 'c1', output: 'settings.tsx' }, 2),
  'not json {',
  cxEvent({ type: 'token_count', info: {} }, 3),
  cxSaid('assistant', ['Added the toggle in settings.tsx.'], 3),
  cxEvent({ type: 'task_complete', turn_id: 't1', last_agent_message: 'Added the toggle in settings.tsx.' }, 3),
];

/** The same chat resumed for more turns, with context Codex and Harbor add in between. */
const CX_RESUMED: readonly unknown[] = [
  ...CX_NEW,
  cxEvent({ type: 'task_started', turn_id: 't2' }, 5),
  cxSaid('user', ['<environment_context>\n  <current_date>2026-12-10</current_date>\n</environment_context>'], 5),
  cxSaid('user', ['<your_preferences>Keep replies short.</your_preferences>'], 5),
  cxSaid('user', ['now run the tests\n<prior_knowledge>Use pnpm.</prior_knowledge>'], 5),
  cxSaid('assistant', ['All 8 pass.'], 6),
  cxEvent({ type: 'task_complete', turn_id: 't2', last_agent_message: 'All 8 pass.' }, 6),
  cxRow('compacted', { message: '', replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'add a dark mode toggle' }] }] }, 7),
  cxSaid('user', ['<heartbeat>\n  <automation_id>nightly</automation_id>\n</heartbeat>'], 8),
  cxSaid('assistant', ['Nightly check done.'], 8),
  cxSaid('user', ['stop that'], 9),
  cxEvent({ type: 'turn_aborted', reason: 'interrupted' }, 9),
  cxSaid('user', ['<turn_aborted>The person stopped the turn.</turn_aborted>'], 9),
  cxSaid('user', ['<image name=[Image #1]>', { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }, '</image>', 'what is wrong here?'], 10),
  cxSaid('assistant', ['The button has no label.'], 11),
];

const asLines = (rows: readonly unknown[]): string[] => rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row)));

function writeRollout(id: string, rows: readonly unknown[], day = '2026/12/10'): string {
  const dir = join(codex, 'sessions', ...day.split('/'));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-12-10T11-00-00-${id}.jsonl`);
  writeFileSync(file, asLines(rows).join('\n') + '\n');
  return file;
}

describe('reading a Codex rollout', () => {
  it('keeps what the person typed and what Codex said in a new chat, and nothing else', async () => {
    const { messages, truncated } = await chatFromCodexLines(asLines(CX_NEW));
    expect(messages).toEqual([
      { role: 'user', text: 'add a dark mode toggle', at: T(1) },
      { role: 'agent', text: 'I will look at the settings page first.\n\nAdded the toggle in settings.tsx.', at: T(2) },
    ]);
    expect(truncated).toBe(false);
  });

  it('reads every turn of a resumed chat and leaves out the context Codex and Harbor add', async () => {
    const { messages } = await chatFromCodexLines(asLines(CX_RESUMED));
    expect(messages).toEqual([
      { role: 'user', text: 'add a dark mode toggle', at: T(1) },
      { role: 'agent', text: 'I will look at the settings page first.\n\nAdded the toggle in settings.tsx.', at: T(2) },
      { role: 'user', text: 'now run the tests', at: T(5) },
      // An automation's run is not the person's words: its reply joins the turn before.
      { role: 'agent', text: 'All 8 pass.\n\nNightly check done.', at: T(6) },
      { role: 'user', text: 'stop that', at: T(9) },
      // The pasted image is listed by what it is, never its bytes.
      {
        role: 'user',
        text: 'what is wrong here?',
        at: T(10),
        images: [{ ref: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown as string, mediaType: 'image/png', bytes: 3, width: null, height: null }],
      },
      { role: 'agent', text: 'The button has no label.', at: T(11) },
    ]);
  });

  it('says why a turn failed, once, as the agent\'s words', async () => {
    const error = { message: "The 'gpt-x' model is not supported.", codex_error_info: 'model_not_found' };
    const { messages } = await chatFromCodexLines(
      asLines([
        cxSaid('user', ['hi'], 0),
        cxEvent({ type: 'error', message: error.message }, 1),
        cxEvent({ type: 'task_complete', last_agent_message: null, error }, 1),
        cxSaid('user', ['and now?'], 2),
        cxEvent({ type: 'task_complete', last_agent_message: null, error: {} }, 3),
      ])
    );
    expect(messages).toEqual([
      { role: 'user', text: 'hi', at: T(0) },
      { role: 'agent', text: "Codex could not answer: The 'gpt-x' model is not supported.", at: T(1) },
      { role: 'user', text: 'and now?', at: T(2) },
      { role: 'agent', text: 'Codex could not answer: no reason given', at: T(3) },
    ]);
  });

  it('reads an older rollout\'s bare items, with no time', async () => {
    const rows = [
      { id: CX, timestamp: T(0), instructions: null },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_instructions>Be brief.</user_instructions>' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'rename the cart' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Renamed.' }] },
    ];
    expect((await chatFromCodexLines(asLines(rows))).messages).toEqual([
      { role: 'user', text: 'rename the cart', at: null },
      { role: 'agent', text: 'Renamed.', at: null },
    ]);
  });

  it('keeps the newest messages and cuts a long one, as for Claude Code', async () => {
    const rows: unknown[] = [];
    for (let i = 0; i < THREAD_MESSAGES_MAX + 10; i += 1) {
      rows.push(i % 2 === 0 ? cxSaid('user', [`ask ${i}`], 0) : cxSaid('assistant', [`reply ${i}`], 0));
    }
    rows.push(cxSaid('user', ['z'.repeat(THREAD_TEXT_MAX + 1)], 1));
    const { messages, truncated } = await chatFromCodexLines(asLines(rows));
    expect(messages).toHaveLength(THREAD_MESSAGES_MAX);
    expect(messages[0]?.text).toBe('reply 11');
    expect(messages[messages.length - 1]?.text).toHaveLength(THREAD_TEXT_MAX);
    expect(truncated).toBe(true);
  });
});

describe('one Codex thread', () => {
  it('reads a chat started from the app, before any hook kept a snapshot', async () => {
    writeRollout(CX, CX_NEW);
    const { thread } = await runThread(CX);
    expect(thread).toMatchObject({ id: CX, vendor: 'codex', source: 'transcript', truncated: false });
    expect(thread.messages.map((m) => m.text)).toEqual(['add a dark mode toggle', 'I will look at the settings page first.\n\nAdded the toggle in settings.tsx.']);
  });

  it('reads the rollout over the snapshot, finding it in any day folder', async () => {
    writeRollout('other-id', [cxSaid('user', ['not this one'], 0)], '2026/12/11');
    writeRollout(CX, CX_RESUMED, '2026/11/30');
    writeSnapshot('codex', CX, { prompts: [{ at: T(1), text: 'add a dark mode toggle' }], lastReply: null });
    const { thread } = await runThread(CX);
    expect(thread).toMatchObject({ vendor: 'codex', source: 'transcript' });
    expect(thread.messages).toHaveLength(7);
  });

  it('reads the rollout the hook kept the path of, and an archived one', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'harbor-thread-cx-kept-'));
    try {
      const file = join(elsewhere, `rollout-2026-12-10T11-00-00-${CX}.jsonl`);
      writeFileSync(file, `${JSON.stringify(cxSaid('user', ['from the kept path'], 0))}\n`);
      writeSnapshot('codex', CX, { transcriptPath: file });
      expect((await runThread(CX)).thread.messages).toEqual([{ role: 'user', text: 'from the kept path', at: T(0) }]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    mkdirSync(join(codex, 'archived_sessions'), { recursive: true });
    writeFileSync(join(codex, 'archived_sessions', 'rollout-2026-12-01T08-00-00-arch-1.jsonl'), `${JSON.stringify(cxSaid('user', ['archived ask'], 0))}\n`);
    expect((await runThread('arch-1')).thread).toMatchObject({ vendor: 'codex', source: 'transcript', messages: [{ text: 'archived ask' }] });
  });

  it('falls back to the snapshot when there is no rollout, and never takes a file whose id only ends the same', async () => {
    writeRollout(`x${CX}`, [cxSaid('user', ['a longer id'], 0)]);
    writeSnapshot('codex', CX, { prompts: [{ at: T(0), text: 'one' }], lastReply: 'Done.', at: T(4) });
    const { thread } = await runThread(CX);
    expect(thread).toMatchObject({ vendor: 'codex', source: 'snapshot' });
    expect(thread.messages.map((m) => m.text)).toEqual(['one', 'Done.']);
  });

  it('leaves a Claude Code thread to its own files, even with a rollout of that id', async () => {
    writeRollout('s1', CX_NEW);
    writeSnapshot('claude', 's1');
    expect((await runThread('s1')).thread).toMatchObject({ vendor: 'claude', source: 'snapshot' });
  });

  it('prints the whole Codex chat for --json', async () => {
    writeRollout(CX, CX_RESUMED);
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    expect(await main(['thread', CX, '--json'])).toBe(0);
    const printed = JSON.parse(out.join('')) as { ok: boolean; thread: { vendor: string; source: string; messages: { role: string }[] } };
    expect(printed).toMatchObject({ ok: true, thread: { vendor: 'codex', source: 'transcript' } });
    expect(printed.thread.messages.map((m) => m.role)).toEqual(['user', 'agent', 'user', 'agent', 'user', 'user', 'agent']);
  });
});
