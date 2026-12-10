/**
 * `harbor thread <id>`: one thread's whole chat. A Claude Code session is read
 * from its own transcript; any other agent from the handoff snapshot. Every test
 * runs in scratch folders (`_isolate-home.ts` moves HOME first, and each test
 * points HARBOR_HOME and CLAUDE_CONFIG_DIR at its own), never the person's own.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  THREAD_MESSAGES_MAX,
  THREAD_TEXT_MAX,
  chatFromLines,
  eventsFromLog,
  renderThread,
  runThread,
  validThreadId,
} from '../commands/thread.js';
import { main } from '../index.js';

let home: string;
let claude: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-thread-'));
  claude = mkdtempSync(join(tmpdir(), 'harbor-thread-claude-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(claude, { recursive: true, force: true });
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
  it('keeps what the person typed and what the agent said, and nothing else', async () => {
    const { messages, truncated } = await chatFromLines(FIXTURE.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))));
    expect(messages).toEqual([
      { role: 'user', text: 'fix the cart', at: T(0) },
      { role: 'agent', text: 'Looking at the cart first.\n\nFound it: the total skips tax.\n\nFixed.', at: T(1) },
      { role: 'user', text: 'now the tests', at: T(5) },
      { role: 'agent', text: 'All 12 green.', at: T(6) },
    ]);
    expect(truncated).toBe(false);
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
