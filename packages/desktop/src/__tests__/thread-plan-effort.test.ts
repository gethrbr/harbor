// Plan mode and effort in the words each agent is run with. Argv builders only:
// nothing here runs an agent or reads a real home.

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { copilotArgs } from '../runners/copilot.js';
import { cursorArgs } from '../runners/cursor.js';
import { geminiArgs } from '../runners/gemini.js';
import { opencodeArgs } from '../runners/opencode.js';
import { effortArgs } from '../runners/shared.js';
import { type CheckedSend, checkSendRequest, claudeArgs, codexArgs, PLAN_NOTE, readStreamLine, withPlanNote } from '../thread-runs.js';

const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-plan-effort-')));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const send = (more: Partial<CheckedSend> = {}): CheckedSend => ({
  id: 'chat-1',
  vendor: 'claude',
  cwd,
  text: 'look at the cart',
  mode: 'plan',
  newChat: false,
  model: null,
  images: [],
  ...more,
});

describe('plan mode', () => {
  it("runs Claude Code in its own plan mode", () => {
    const argv = claudeArgs(send());
    expect(argv.slice(3, 5)).toEqual(['--permission-mode', 'plan']);
    // The words go on stdin as a stream-json line, never in the arguments.
    expect(argv.slice(-2)).toEqual(['--input-format', 'stream-json']);
    expect(argv).not.toContain('look at the cart');
  });

  it('runs Cursor, Gemini CLI and OpenCode in their own plan modes', () => {
    expect(cursorArgs(send({ vendor: 'cursor' }))).toEqual(expect.arrayContaining(['--mode', 'plan']));
    expect(geminiArgs(send({ vendor: 'gemini' }))).toContain('--approval-mode=plan');
    expect(opencodeArgs(send({ vendor: 'opencode' }))).toEqual(expect.arrayContaining(['--agent', 'plan']));
  });

  it('runs Codex and Copilot read-only, the message asking for a plan', () => {
    expect(codexArgs(send({ vendor: 'codex' }))).toEqual(expect.arrayContaining(['-c', 'sandbox_mode="read-only"']));
    expect(copilotArgs(send({ vendor: 'copilot' }))).toEqual(expect.arrayContaining(['--deny-tool=shell', '--deny-tool=write']));
    expect(withPlanNote(send()).text).toBe(`look at the cart\n\n${PLAN_NOTE}`);
    expect(withPlanNote(send({ mode: 'edits' })).text).toBe('look at the cart');
  });

  it("reads Claude Code's ExitPlanMode as the plan, not as a tool line", () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Here is how.' }, { type: 'tool_use', name: 'ExitPlanMode', input: { plan: '  1. Read cart.ts\n2. Fix the total  ' } }] },
    });
    expect(readStreamLine(line)).toEqual([
      { kind: 'text', text: 'Here is how.' },
      { kind: 'plan', text: '1. Read cart.ts\n2. Fix the total' },
    ]);
    const empty = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'ExitPlanMode', input: {} }] } });
    expect(readStreamLine(empty)).toEqual([]);
  });

  it('takes plan as a mode from the page', () => {
    const checked = checkSendRequest({ id: 'chat-1', vendor: 'claude', cwd, text: 'hi', mode: 'plan', newChat: false, model: null });
    expect(checked).toMatchObject({ mode: 'plan' });
  });
});

describe('effort', () => {
  it("passes each agent's own flag, and none for the default", () => {
    expect(effortArgs('claude', 'high')).toEqual(['--effort', 'high']);
    expect(effortArgs('codex', 'low')).toEqual(['-c', 'model_reasoning_effort="low"']);
    expect(effortArgs('copilot', 'medium')).toEqual(['--reasoning-effort=medium']);
    for (const vendor of ['cursor', 'gemini', 'opencode']) expect(effortArgs(vendor, 'high')).toEqual([]);
    expect(effortArgs('claude', null)).toEqual([]);
    expect(effortArgs('claude', undefined)).toEqual([]);
  });

  it('puts it in the words Claude Code, Codex and Copilot run with', () => {
    expect(claudeArgs(send({ mode: 'edits', effort: 'high' }))).toEqual(expect.arrayContaining(['--effort', 'high']));
    const codex = codexArgs(send({ vendor: 'codex', mode: 'edits', effort: 'low', newChat: true }));
    expect(codex).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort="low"']));
    // Every flag before the message.
    expect(codex.indexOf('model_reasoning_effort="low"')).toBeLessThan(codex.indexOf('--'));
    expect(copilotArgs(send({ vendor: 'copilot', mode: 'edits', effort: 'medium' }))).toContain('--reasoning-effort=medium');
    expect(claudeArgs(send({ mode: 'edits' })).join(' ')).not.toContain('--effort');
  });

  it('turns Claude in Chrome on, except for a look-only run', () => {
    expect(claudeArgs(send({ mode: 'edits' }))).toContain('--chrome');
    expect(claudeArgs(send({ mode: 'ask', lookOnly: true }))).not.toContain('--chrome');
  });

  it('takes only the levels the agent takes', () => {
    const base = { id: 'chat-1', vendor: 'claude', cwd, text: 'hi', mode: 'edits', newChat: false, model: null };
    expect(checkSendRequest({ ...base, effort: 'high' })).toMatchObject({ effort: 'high' });
    expect(checkSendRequest({ ...base, effort: null })).not.toHaveProperty('effort');
    expect(checkSendRequest(base)).not.toHaveProperty('effort');
    expect(checkSendRequest({ ...base, effort: '--yolo' })).toEqual({
      error: 'Harbor could not send this: choose how hard the agent thinks (low, medium, high, extra high or max).',
    });
    expect(checkSendRequest({ ...base, effort: 'max' })).toMatchObject({ effort: 'max' });
    expect(checkSendRequest({ ...base, effort: 'xhigh' })).toMatchObject({ effort: 'xhigh' });
    expect(checkSendRequest({ ...base, vendor: 'codex', effort: 'max' })).toMatchObject({ effort: 'max' });
    expect(checkSendRequest({ ...base, vendor: 'copilot', effort: 'max' })).toEqual({
      error: 'Harbor could not send this: GitHub Copilot does not take that effort level. Choose low, medium or high.',
    });
  });
});
