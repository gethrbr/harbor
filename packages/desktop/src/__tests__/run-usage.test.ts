// The tokens of the Cursor turns Harbor runs: read off the `result` line, kept per chat
// in a small file, and laid into the chat the CLI read (Cursor's own files keep none).
// Cursor is a fake on a scratch PATH; no real agent runs, and every file is a scratch one.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ThreadDetail, ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { cursorUsage, newCursorLineState, readCursorLine } from '../runners/cursor.js';
import { RUN_USAGE_MAX_CHATS, RUN_USAGE_MAX_TURNS, RunUsage, usageOfTurns, withRunUsage } from '../run-usage.js';
import { ThreadRuns } from '../thread-runs.js';

/** Cursor's lines as its 2026.10 bundle writes them: init with the model, then a result with `usage`. */
const FAKE_CURSOR = `
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const text = process.argv[process.argv.length - 1];
say({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: process.cwd(), session_id: 'cursor-chat-9', model: 'Claude 4.5 Sonnet', permissionMode: 'default' });
say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, session_id: 'cursor-chat-9' });
if (text === 'no usage') {
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: 'cursor-chat-9' });
} else {
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: 'cursor-chat-9', request_id: 'r1',
    usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 9000, cacheWriteTokens: 50 } });
}
`;

const NEW_ID = '3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b';

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-run-usage-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  const script = join(bin, 'cursor-agent');
  writeFileSync(script, `#!${process.execPath}\n${FAKE_CURSOR}`);
  chmodSync(script, 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const request = (text: string, more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 'chat-1',
  vendor: 'cursor',
  cwd,
  text,
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
});

/** Run one send until its agent has exited, and the events it streamed. */
async function runToEnd(runs: ThreadRuns, send: ThreadSendRequest): Promise<ThreadRunEvent[]> {
  const events = await runToDone(runs, send);
  await runs.waitForExit(send.id);
  return events;
}

function runToDone(runs: ThreadRuns, send: ThreadSendRequest): Promise<ThreadRunEvent[]> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(send, (event) => {
      events.push(event);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

const tokens = { input: 1200, output: 340, cacheRead: 9000, cacheWrite: 50 };

describe("Cursor's result line", () => {
  it('says the tokens and the model the init line named, before the end', () => {
    const state = newCursorLineState();
    readCursorLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'GPT-5' }), state);
    const line = { type: 'result', subtype: 'success', is_error: false, result: '', usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 9000, cacheWriteTokens: 50 } };
    expect(readCursorLine(JSON.stringify(line), state)).toEqual([
      { kind: 'usage', tokens, model: 'GPT-5' },
      { kind: 'done', ok: true },
    ]);
    // A failed run still says what it used.
    expect(readCursorLine(JSON.stringify({ ...line, is_error: true, result: 'Out of requests.' }), state)).toEqual([
      { kind: 'usage', tokens, model: 'GPT-5' },
      { kind: 'done', ok: false, error: 'Out of requests.' },
    ]);
  });

  it('says nothing of usage when the line carries none, or none that counts', () => {
    expect(readCursorLine(JSON.stringify({ type: 'result', is_error: false }), newCursorLineState())).toEqual([{ kind: 'done', ok: true }]);
    expect(cursorUsage(undefined)).toBeNull();
    expect(cursorUsage({ inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(cursorUsage({ tokens: 5 })).toBeNull();
    expect(cursorUsage({ inputTokens: -3, outputTokens: 2.6, cacheReadTokens: 'x' })).toEqual({ input: 0, output: 3, cacheRead: 0, cacheWrite: 0 });
  });
});

describe('the kept usage', () => {
  it('sums the turns, lists each model once, and says no cost, context or billing', () => {
    const usage = usageOfTurns([
      { at: '2026-12-11T09:00:00.000Z', model: 'GPT-5', ...tokens },
      { at: '2026-12-11T09:05:00.000Z', model: 'GPT-5', input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      { at: '2026-12-11T09:09:00.000Z', model: null, input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
    ]);
    expect(usage).toMatchObject({ input: 1202, output: 343, cacheRead: 9004, cacheWrite: 55, models: ['GPT-5'], estimatedCostUsd: null, context: null, billing: null, limits: null });
    expect(usage?.turns).toHaveLength(3);
    expect(usage?.turns[0]).toEqual({ at: '2026-12-11T09:00:00.000Z', model: 'GPT-5', ...tokens, estimatedCostUsd: null });
    expect(usageOfTurns([])).toBeNull();
  });

  it('is kept in its file across a restart, per agent and chat', () => {
    const file = join(root, 'kept', 'run-usage.json');
    const kept = new RunUsage(file);
    kept.note('cursor', 'c1', { at: '2026-12-11T09:00:00.000Z', model: 'GPT-5', ...tokens });
    expect(existsSync(file)).toBe(true);
    const again = new RunUsage(file);
    expect(again.usage('cursor', 'c1')).toMatchObject({ output: 340 });
    expect(again.usage('codex', 'c1')).toBeNull();
    expect(again.usage('cursor', 'c2')).toBeNull();
  });

  it('keeps the newest turns of each chat and the chats used last, and starts empty on a bad file', () => {
    const file = join(root, 'capped.json');
    const kept = new RunUsage(file);
    for (let turn = 0; turn < RUN_USAGE_MAX_TURNS + 5; turn += 1) {
      kept.note('cursor', 'long', { at: `t${turn}`, model: null, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    expect(kept.usage('cursor', 'long')?.turns).toHaveLength(RUN_USAGE_MAX_TURNS);
    expect(kept.usage('cursor', 'long')?.turns[0]?.at).toBe('t5');
    for (let chat = 0; chat < RUN_USAGE_MAX_CHATS; chat += 1) kept.note('cursor', `c${chat}`, { at: 'x', model: null, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(kept.usage('cursor', 'long')).toBeNull();
    expect(kept.usage('cursor', `c${RUN_USAGE_MAX_CHATS - 1}`)).not.toBeNull();
    writeFileSync(file, 'not json');
    expect(new RunUsage(file).usage('cursor', 'c1')).toBeNull();
  });

  it('is laid into a chat whose CLI read found none, and never over usage the CLI read', () => {
    const kept = new RunUsage();
    kept.note('cursor', 'c1', { at: '2026-12-11T09:00:00.000Z', model: 'GPT-5', ...tokens });
    const thread: ThreadDetail = { id: 'c1', vendor: 'cursor', source: 'transcript', messages: [], events: [], truncated: false, usage: null };
    expect(withRunUsage(thread, kept).usage).toMatchObject({ output: 340 });
    const { usage: _none, ...older } = thread;
    expect(withRunUsage(older, kept).usage).toMatchObject({ output: 340 });
    const read = usageOfTurns([{ at: 'x', model: 'm', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }]);
    expect(withRunUsage({ ...thread, usage: read }, kept).usage).toBe(read);
    expect(withRunUsage({ ...thread, id: 'other' }, kept)).toEqual({ ...thread, id: 'other' });
  });

  it('lays the kept turns into a chat whose record says only how full the context is', () => {
    const kept = new RunUsage();
    kept.note('antigravity', 'a1', { at: '2026-12-16T22:01:08.000Z', model: 'gemini-4-neon-high', ...tokens });
    const base = usageOfTurns([{ at: 'x', model: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]);
    if (base === null) throw new Error('no usage');
    const contextOnly = { ...base, turns: [], context: { used: 286_782, window: 1_048_576, model: null }, billing: 'subscription' as const };
    const thread: ThreadDetail = { id: 'a1', vendor: 'antigravity', source: 'transcript', messages: [], events: [], truncated: false, usage: contextOnly };
    const usage = withRunUsage(thread, kept).usage;
    expect(usage?.turns.map((turn) => turn.model)).toEqual(['gemini-4-neon-high']);
    expect(usage).toMatchObject({ output: 340, billing: 'subscription', context: { used: 286_782, window: 1_048_576 } });
  });
});

describe('a Cursor run Harbor starts', () => {
  it('keeps what each turn used under the chat id Cursor said, and never shows it as words', async () => {
    const usage = new RunUsage();
    const runs = new ThreadRuns({ env: { PATH: bin }, usage, newRunId: () => 'run-1' });
    const events = await runToEnd(runs, request('go', { id: NEW_ID, newChat: true }));
    // One assistant line with no flush after it reads as a delta, made whole at the result.
    expect(events.map((event) => event.kind)).toEqual(['session', 'text-delta', 'text', 'done']);
    expect(usage.usage('cursor', NEW_ID)).toBeNull();
    expect(usage.usage('cursor', 'cursor-chat-9')).toMatchObject({ ...tokens, models: ['Claude 4.5 Sonnet'] });
    // A resumed chat keeps the page's id, and its turns add up.
    await runToEnd(runs, request('go'));
    await runToEnd(runs, request('go'));
    await runToEnd(runs, request('no usage'));
    expect(usage.usage('cursor', 'chat-1')?.turns).toHaveLength(2);
    expect(usage.usage('cursor', 'chat-1')?.output).toBe(680);
  });
});
