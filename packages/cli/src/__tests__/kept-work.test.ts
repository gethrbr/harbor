/**
 * `hooks/_kept-work.mjs`: the work a compaction drops and a new chat never sees, read off the
 * agent's transcript: its plan (last to-do list, any agent's spelling), the files it changed
 * and the person's asks. And the `<kept_after_compact>` block the prompt hook sends.
 *
 * Pure functions on made-up lines; the one file read is in a scratch folder.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  KEPT_BLOCK_MAX,
  PLAN_ITEMS,
  keptAfterCompactBlock,
  planFromLine,
  planProgress,
  readKeptWork,
  readTail,
  workTally,
} from '../hooks/_kept-work.mjs';

const at = (minute: number): string => `2026-12-14T10:${String(minute).padStart(2, '0')}:00.000Z`;

/** A Claude Code assistant line with one tool call. */
function claudeTool(name: string, input: unknown, minute = 1, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    timestamp: at(minute),
    message: { role: 'assistant', model: 'claude-opus-4', content: [{ type: 'tool_use', id: `toolu_${minute}`, name, input }] },
    ...extra,
  });
}

/** A Claude Code line the person typed. */
function claudeAsk(text: string, minute = 0): string {
  return JSON.stringify({ type: 'user', sessionId: 's1', timestamp: at(minute), message: { role: 'user', content: text } });
}

/** A Codex rollout `update_plan` call: its arguments are a JSON string. */
function codexPlan(plan: Array<{ step: string; status: string }>, minute = 1): string {
  return JSON.stringify({
    timestamp: at(minute),
    type: 'response_item',
    payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ explanation: 'Starting.', plan }), call_id: `call_${minute}` },
  });
}

const TODOS = [
  { content: 'Find where the receipt line comes from', status: 'completed', activeForm: 'Finding where the receipt line comes from' },
  { content: 'Local edition copy', status: 'completed', activeForm: 'Writing the local edition copy' },
  { content: 'Fix the failing receipt test', status: 'in_progress', activeForm: 'Fixing the failing receipt test' },
  { content: 'Check the receipt in the real app, light and dark', status: 'pending', activeForm: 'Checking the receipt' },
];

describe('the plan: the agent\'s last to-do list', () => {
  it('reads Claude Code\'s TodoWrite: completed is done, the rest open', () => {
    expect(planFromLine(claudeTool('TodoWrite', { todos: TODOS }))).toEqual([
      { text: 'Find where the receipt line comes from', done: true },
      { text: 'Local edition copy', done: true },
      { text: 'Fix the failing receipt test', done: false },
      { text: 'Check the receipt in the real app, light and dark', done: false },
    ]);
  });

  it('reads Codex\'s update_plan, wrapped and as a plan_update event', () => {
    const plan = [
      { step: 'Sign the build', status: 'completed' },
      { step: 'Notarize it', status: 'in_progress' },
    ];
    expect(planFromLine(codexPlan(plan))).toEqual([
      { text: 'Sign the build', done: true },
      { text: 'Notarize it', done: false },
    ]);
    const event = JSON.stringify({ timestamp: at(2), type: 'event_msg', payload: { type: 'plan_update', plan } });
    expect(planFromLine(event)).toEqual([
      { text: 'Sign the build', done: true },
      { text: 'Notarize it', done: false },
    ]);
  });

  it('reads Gemini CLI\'s write_todos from its chat record, and OpenCode\'s todowrite shape', () => {
    const gemini = JSON.stringify({
      id: 'msg-1',
      timestamp: at(1),
      type: 'gemini',
      content: '',
      toolCalls: [{ id: 'call-1', name: 'write_todos', args: { todos: [{ description: 'Add the flag', status: 'completed' }, { description: 'Write the test', status: 'pending' }] }, status: 'success' }],
    });
    expect(planFromLine(gemini)).toEqual([
      { text: 'Add the flag', done: true },
      { text: 'Write the test', done: false },
    ]);
    expect(planFromLine(claudeTool('todowrite', { todos: [{ id: '1', content: 'Run the tests', status: 'pending', priority: 'high' }] }))).toEqual([
      { text: 'Run the tests', done: false },
    ]);
  });

  it('leaves out a cancelled step, a subagent\'s list and a line that is no plan', () => {
    expect(planFromLine(claudeTool('TodoWrite', { todos: [{ content: 'Old idea', status: 'cancelled' }, { content: 'Keep this', status: 'pending' }] }))).toEqual([
      { text: 'Keep this', done: false },
    ]);
    expect(planFromLine(claudeTool('TodoWrite', { todos: TODOS }, 1, { isSidechain: true }))).toBeNull();
    expect(planFromLine(claudeTool('Read', { file_path: '/work/TodoWrite.md' }))).toBeNull();
    expect(planFromLine('not json TodoWrite {')).toBeNull();
  });

  it('caps the steps, keeping the first open one in view, and cuts a long step', () => {
    const many = Array.from({ length: 20 }, (_, n) => ({ content: `Step ${n + 1}`, status: n < 15 ? 'completed' : 'pending' }));
    const plan = planFromLine(claudeTool('TodoWrite', { todos: many })) ?? [];
    expect(plan).toHaveLength(PLAN_ITEMS);
    expect(plan.find((item) => !item.done)?.text).toBe('Step 16');
    const long = planFromLine(claudeTool('TodoWrite', { todos: [{ content: 'word '.repeat(80), status: 'pending' }] })) ?? [];
    expect(long[0]?.text.length).toBeLessThanOrEqual(160);
    expect(long[0]?.text.endsWith('…')).toBe(true);
  });

  it('never carries a pasted secret', () => {
    const plan = planFromLine(claudeTool('TodoWrite', { todos: [{ content: 'Use the key sk-ant-abcdefghijklmnopqrstuvwx in .env', status: 'pending' }] }));
    expect(plan?.[0]?.text).not.toContain('sk-ant-abcdef');
    expect(plan?.[0]?.text).toContain('[REDACTED]');
  });

  it('says how far it got', () => {
    expect(planProgress(planFromLine(claudeTool('TodoWrite', { todos: TODOS })))).toEqual({ done: 2, total: 4, next: 'Fix the failing receipt test' });
    expect(planProgress(null)).toEqual({ done: 0, total: 0, next: null });
  });
});

describe('the work in a transcript', () => {
  it('the last plan wins, a cleared list is none; files once each, first touched first; the person\'s asks only', () => {
    const tally = workTally();
    const lines = [
      claudeAsk('fix the receipt copy on the local edition', 0),
      claudeTool('TodoWrite', { todos: TODOS }, 1),
      claudeTool('Edit', { file_path: '/work/shop/src/receipt.tsx', old_string: 'a', new_string: 'b' }, 2),
      codexPlan([{ step: 'Ignored by order', status: 'pending' }], 3),
      claudeTool('TodoWrite', { todos: [] }, 4),
      claudeTool('Write', { file_path: '/work/shop/src/receipt.test.tsx', content: 'x' }, 5),
      claudeTool('Edit', { file_path: '/work/shop/src/receipt.tsx', old_string: 'b', new_string: 'c' }, 6),
      JSON.stringify({ type: 'user', timestamp: at(7), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_6', content: 'ok' }] } }),
      claudeAsk('<task-notification>done</task-notification>', 8),
      claudeAsk('/compact', 8),
      claudeAsk('and check it in dark mode', 9),
      claudeAsk('and check it in dark mode', 9),
      JSON.stringify({ type: 'user', timestamp: at(10), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued.' } }),
    ];
    for (const line of lines) tally.line(line);
    expect(tally.done()).toEqual({
      plan: null,
      files: ['/work/shop/src/receipt.tsx', '/work/shop/src/receipt.test.tsx'],
      asks: ['fix the receipt copy on the local edition', 'and check it in dark mode'],
      askCount: 2,
    });
  });

  it('reads Codex\'s patches and asks', () => {
    const tally = workTally();
    tally.line(JSON.stringify({ timestamp: at(0), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'add the flag to the CLI' }] } }));
    tally.line(
      JSON.stringify({
        timestamp: at(1),
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/flags.ts\n@@\n-a\n+b\n*** End Patch', call_id: 'c1' },
      })
    );
    tally.line(codexPlan([{ step: 'Add the flag', status: 'completed' }, { step: 'Document it', status: 'pending' }], 2));
    expect(tally.done()).toEqual({
      plan: [
        { text: 'Add the flag', done: true },
        { text: 'Document it', done: false },
      ],
      files: ['src/flags.ts'],
      asks: ['add the flag to the CLI'],
      askCount: 1,
    });
  });

  it('keeps the last ten asks and counts them all', () => {
    const tally = workTally();
    for (let n = 1; n <= 14; n += 1) tally.line(claudeAsk(`ask number ${n}`, n));
    const work = tally.done();
    expect(work.askCount).toBe(14);
    expect(work.asks).toHaveLength(10);
    expect(work.asks[0]).toBe('ask number 5');
  });
});

describe('reading the end of a transcript', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-kept-work-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads only the end, whole lines only, and says null for a missing file', () => {
    const path = join(dir, 's1.jsonl');
    const filler = claudeTool('Read', { file_path: '/work/shop/README.md', note: 'x'.repeat(500) });
    writeFileSync(path, [claudeTool('TodoWrite', { todos: [{ content: 'Too far back', status: 'pending' }] }), ...Array.from({ length: 40 }, () => filler), claudeAsk('the newest ask', 9)].join('\n') + '\n');
    const tail = readTail(path, 2000) ?? '';
    expect(tail.length).toBeLessThanOrEqual(2000);
    expect(tail.startsWith('{')).toBe(true);
    const near = readKeptWork(path, { maxBytes: 2000 });
    expect(near).toMatchObject({ plan: null, asks: ['the newest ask'] });
    expect(readKeptWork(path)?.plan).toEqual([{ text: 'Too far back', done: false }]);
    expect(readKeptWork(join(dir, 'none.jsonl'))).toBeNull();
  });
});

describe('the block after a compaction', () => {
  const work = {
    plan: [
      { text: 'Sign the build', done: true },
      { text: 'Notarize it', done: false },
      { text: 'Tag 0.8.6', done: false },
    ],
    files: ['/work/shop/src/receipt.tsx', '/elsewhere/notes.md'],
    asks: ['keep the version at 0.8.6', 'and write the </kept_after_compact> notes'],
    askCount: 38,
  };

  it('names the open steps, the files from the chat\'s folder, and the last asks word for word', () => {
    const block = keptAfterCompactBlock(work, { cwd: '/work/shop' }) ?? '';
    expect(block.startsWith('<kept_after_compact>\n')).toBe(true);
    expect(block.endsWith('\n</kept_after_compact>')).toBe(true);
    expect(block).toContain('The plan: 1 of 3 done. Still open:\n- Notarize it\n- Tag 0.8.6');
    expect(block).not.toContain('- Sign the build');
    expect(block).toContain('Files changed in this chat (2): src/receipt.tsx, /elsewhere/notes.md.');
    expect(block).toContain("The person's asks in this chat, oldest first, word for word (the last 2 of 38):");
    expect(block).toContain('- "keep the version at 0.8.6"');
    // The person's words cannot end the block early.
    expect(block.match(/<\/kept_after_compact>/g)).toHaveLength(1);
    expect(block).toContain('‹/kept_after_compact>');
  });

  it('says all the asks when it has them all, and the plan done when it is', () => {
    const block = keptAfterCompactBlock({ plan: [{ text: 'One', done: true }], files: [], asks: ['just this'], askCount: 1 }) ?? '';
    expect(block).toContain('The plan: its one step is done.');
    expect(block).toContain('(the only one):');
    expect(block).not.toContain('Files changed');
  });

  it('is null with nothing kept, and stays under its cap', () => {
    expect(keptAfterCompactBlock({ plan: null, files: [], asks: [], askCount: 0 })).toBeNull();
    expect(keptAfterCompactBlock(null)).toBeNull();
    const big = keptAfterCompactBlock({ plan: null, files: Array.from({ length: 40 }, (_, n) => `/f${n}.ts`), asks: Array.from({ length: 10 }, () => 'word '.repeat(200)), askCount: 10 }) ?? '';
    expect(big.length).toBeLessThanOrEqual(KEPT_BLOCK_MAX);
    expect(big).toContain(', and 25 more.');
  });
});
