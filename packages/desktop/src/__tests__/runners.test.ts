// The box under a thread, for Cursor, Copilot, Gemini CLI and OpenCode.
// Each agent is a fake on a scratch PATH that prints lines in that agent's own
// format, so no test ever runs a real agent or touches the real ~/.cursor,
// ~/.copilot, ~/.gemini or ~/.config/opencode (the HOME is a scratch one too).

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RunMode, ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { antigravityArgs, antigravityRefusal, newAntigravityLineState, readAntigravityLine } from '../runners/antigravity.js';
import { copilotArgs, newCopilotLineState, readCopilotLine } from '../runners/copilot.js';
import { cursorArgs, newCursorLineState, readCursorLine } from '../runners/cursor.js';
import { geminiArgs, newGeminiLineState, readGeminiLine } from '../runners/gemini.js';
import { newOpenCodeLineState, opencodeArgs, readOpenCodeLine } from '../runners/opencode.js';
import { harborSaveOf, harborSaveResult, isHarborSaveTool } from '../runners/shared.js';
import type { RunUsage } from '../run-usage.js';
import { PLAN_NOTE, ThreadRuns, type CheckedSend } from '../thread-runs.js';

/** Shared by every fake: print one JSON line. */
const SAY = `const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');`;

/** The value of `--prompt=` in the fake's own argv. */
const PROMPT_ARG = `const text = (process.argv.find((arg) => arg.startsWith('--prompt=')) ?? '').slice('--prompt='.length);`;

/** `cursor-agent -p --output-format stream-json` lines, chosen by the message (its last word). */
const FAKE_CURSOR = `
${SAY}
const text = process.argv[process.argv.length - 1];
const assistant = (words, more = {}) => say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: words }] }, session_id: 'cursor-chat-1', ...more });
// With --stream-partial-output: each delta, then the whole segment (with model_call_id before a tool).
const delta = (words) => assistant(words, { timestamp_ms: 1 });
const call = (subtype, id, tool_call) => say({ type: 'tool_call', subtype, call_id: id, tool_call, session_id: 'cursor-chat-1' });
if (text === 'reply') {
  say({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: process.cwd(), session_id: 'cursor-chat-1', model: 'Auto', permissionMode: 'default' });
  say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'reply' }] }, session_id: 'cursor-chat-1' });
  process.stdout.write('not json at all\\n');
  say({ type: 'thinking', subtype: 'delta', text: 'Hmm.', session_id: 'cursor-chat-1' });
  delta('Look');
  delta('ing.');
  assistant('Looking.', { model_call_id: 'mc1', timestamp_ms: 2 });
  call('started', 'c1', { shellToolCall: { args: { command: 'ls -la\\n  src' } } });
  call('completed', 'c1', { shellToolCall: { args: { command: 'ls -la\\n  src' }, result: { success: {} } } });
  call('started', 'c2', { editToolCall: { args: { path: '/work/shop/cart.ts' } } });
  call('started', 'c3', { updateTodosToolCall: { args: { todos: [] } } });
  call('started', 'c4', { mcpToolCall: { args: { name: 'harbor-harbor_get_knowledge', toolName: 'harbor_get_knowledge', providerIdentifier: 'harbor', args: {} } } });
  call('started', 'c5', { globToolCall: { args: { globPattern: '**/*.ts', targetDirectory: '.' } } });
  delta('Ha');
  // A delta that repeats the segment so far: held, and read as a delta when more words follow.
  delta('Ha');
  delta(', fixed.');
  // The end flush has no model_call_id: the same shape as a delta, and the result comes next.
  delta('HaHa, fixed.');
  say({ type: 'result', subtype: 'success', is_error: false, duration_ms: 10, result: 'Looking.HaHa, fixed.', session_id: 'cursor-chat-1', usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 100, cacheWriteTokens: 0 } });
} else if (text === 'args') {
  say({ type: 'system', subtype: 'init', session_id: 'from-cursor' });
  assistant(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
  say({ type: 'result', subtype: 'success', is_error: false, result: '' });
} else if (text === 'stderr only') {
  process.stderr.write('Workspace Trust Required\\n');
  process.exit(1);
}
`;

/** `copilot --output-format json` lines, chosen by the message (the value of \`--prompt=\`). */
const FAKE_COPILOT = `
${SAY}
${PROMPT_ARG}
let n = 0;
const event = (type, data) => say({ type, data, id: 'e' + ++n, parentId: null, timestamp: '2026-12-10T00:00:00Z' });
const result = (exitCode) => say({ type: 'result', timestamp: '2026-12-10T00:00:00Z', sessionId: 'copilot-chat-1', exitCode, usage: {} });
if (text === 'reply') {
  event('assistant.turn_start', { turnId: '0' });
  process.stdout.write('not json at all\\n');
  event('assistant.message', { messageId: 'm1', content: 'Looking.', toolRequests: [{ toolCallId: 't0', name: 'report_intent' }] });
  event('tool.execution_start', { toolCallId: 't0', toolName: 'report_intent', arguments: { intent: 'Looking' } });
  event('tool.execution_start', { toolCallId: 't1', toolName: 'bash', arguments: { command: 'npm test', description: 'Run the tests' } });
  event('tool.execution_complete', { toolCallId: 't1', success: true });
  event('tool.execution_start', { toolCallId: 't2', toolName: 'edit', arguments: { path: '/work/shop/cart.ts' } });
  event('tool.execution_start', { toolCallId: 't3', toolName: 'harbor-harbor_get_knowledge', mcpServerName: 'harbor', mcpToolName: 'harbor_get_knowledge', arguments: {} });
  event('assistant.message_delta', { messageId: 'm2', deltaContent: 'A sub-agent ', parentToolCallId: 't9' });
  event('assistant.message', { messageId: 'm2', content: 'A sub-agent says this.', parentToolCallId: 't9' });
  event('assistant.message', { messageId: 'm3', content: '' });
  event('assistant.message_delta', { messageId: 'm4', deltaContent: 'Fixed ' });
  event('assistant.message_delta', { messageId: 'm4', deltaContent: 'it.' });
  event('assistant.message', { messageId: 'm4', content: 'Fixed it.' });
  event('assistant.turn_end', { turnId: '0' });
  result(0);
} else if (text.startsWith('args')) {
  event('assistant.message', { messageId: 'm1', content: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) });
  result(0);
} else if (text === 'failed') {
  event('session.error', { errorType: 'authorization', message: 'You are not signed in to Copilot.' });
  result(1);
} else if (text === 'stderr only') {
  process.stderr.write('Error: Model "x" from --model flag is not available.\\n');
  process.exit(1);
}
`;

/** `gemini --output-format stream-json` lines, chosen by the message (the value of \`--prompt=\`). */
const FAKE_GEMINI = `
${SAY}
${PROMPT_ARG}
const at = { timestamp: '2026-12-10T00:00:00Z' };
const delta = (content) => say({ type: 'message', ...at, role: 'assistant', content, delta: true });
if (text === 'reply') {
  say({ type: 'init', ...at, session_id: 'gemini-chat-1', model: 'gemini-2.5-pro' });
  say({ type: 'message', ...at, role: 'user', content: 'reply' });
  process.stdout.write('not json at all\\n');
  delta('Look');
  delta('ing.');
  say({ type: 'tool_use', ...at, tool_name: 'run_shell_command', tool_id: 't1', parameters: { command: 'ls -la', description: 'List' } });
  say({ type: 'tool_result', ...at, tool_id: 't1', status: 'success', output: 'a b' });
  say({ type: 'tool_use', ...at, tool_name: 'write_todos', tool_id: 't2', parameters: { todos: [] } });
  say({ type: 'tool_use', ...at, tool_name: 'replace', tool_id: 't3', parameters: { file_path: '/work/shop/cart.ts', old_string: 'a', new_string: 'b' } });
  say({ type: 'error', ...at, severity: 'warning', message: 'Retrying.' });
  delta('Fixed ');
  delta('it.');
  say({ type: 'result', ...at, status: 'success', stats: {} });
} else if (text === 'args') {
  delta(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
  say({ type: 'result', ...at, status: 'success', stats: {} });
} else if (text === 'failed') {
  say({ type: 'error', ...at, severity: 'error', message: 'Stream ended.' });
  say({ type: 'result', ...at, status: 'error', error: { type: 'Error', message: '[API Error: Quota exceeded.]' }, stats: {} });
} else if (text === 'error no words') {
  say({ type: 'error', ...at, severity: 'error', message: 'Invalid stream.' });
  say({ type: 'result', ...at, status: 'error', stats: {} });
} else if (text === 'partial then exit') {
  delta('Half an answer.');
  process.stderr.write('Gemini CLI is not running in a trusted directory.\\n');
  process.exit(55);
} else if (text === 'untrusted') {
  // Gemini CLI 0.72.1, word for word: longer than the stderr tail a failure shows.
  process.stderr.write('Gemini CLI is not running in a trusted directory. To proceed, either use \`--skip-trust\`, set the \`GEMINI_CLI_TRUST_WORKSPACE=true\` environment variable, or trust this directory in interactive mode. For more details, see https://geminicli.com/docs/cli/trusted-folders/#headless-and-automated-environments\\n');
  process.exit(55);
}
`;

/**
 * `agy -p <text> --output-format stream-json` lines, chosen by the message (the value
 * after `-p`). Shapes copied from real agy 1.5.31 runs, 2026-12-15.
 */
const FAKE_AGY = `
${SAY}
const text = process.argv[process.argv.indexOf('-p') + 1];
const chat = process.argv.includes('--conversation') ? process.argv[process.argv.indexOf('--conversation') + 1] : 'agy-chat-1';
const step = (step_index, more) => say({ event: 'step_update', step_update: { conversation_id: chat, step_index, ...more } });
const words = (step_index, state, text_delta, more = {}) => step(step_index, { state, step_type: 'agent_response', ...(text_delta === '' ? {} : { text_delta }), ...more });
const tool = (step_index, state, name, parameters, more = {}) =>
  step(step_index, { state, step_type: 'tool', tool_name: name, tool_info: { name, parameters, ...more } });
const usage = { input_tokens: 2309, output_tokens: 393, thinking_tokens: 121, cache_read_tokens: 8477, total_tokens: 2702 };
const result = (more) => say({ event: 'result', result: { conversation_id: chat, duration_seconds: 1, num_turns: 1, usage, ...more } });
if (text === 'reply') {
  say({ event: 'init', conversation_id: chat, init: { model: 'gemini-4-neon-low', cwd: process.cwd(), tools: ['view_file'], permission_mode: 'default' } });
  step(0, { state: 'DONE', step_type: 'user_input' });
  process.stdout.write('not json at all\\n');
  words(1, 'ACTIVE', 'Look');
  words(1, 'DONE', 'ing.\\n', { usage });
  tool(2, 'ACTIVE', 'run_command', { CommandLine: 'ls -la' });
  tool(2, 'DONE', 'run_command', { CommandLine: 'ls -la' }, { output: 'Command exited with code 0.' });
  tool(3, 'ACTIVE', 'manage_task', {});
  tool(4, 'ACTIVE', 'edit_file', { Path: '/work/shop/cart.ts' });
  tool(4, 'ERROR', 'edit_file', { Path: '/work/shop/cart.ts' }, { error: { type: 'TOOL_ERROR', message: 'denied' } });
  words(5, 'DONE', '', { usage });
  words(6, 'ACTIVE', 'Fixed ');
  words(6, 'DONE', 'it.\\n', { usage });
  result({ status: 'SUCCESS', response: 'Looking.\\nFixed it.\\n', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] });
} else if (text === 'args') {
  say({ event: 'init', conversation_id: chat, init: { model: 'gemini-4-neon-low' } });
  words(1, 'DONE', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
  result({ status: 'SUCCESS', response: '' });
} else if (text === 'unknown model') {
  // agy 1.5.31, word for word: the error lists every model after its first line.
  result({ conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (--model "x" --effort ""): model x is not recognized as a known model or custom model in settings\\nAvailable models:\\n  Gemini 4 Neon (High)', finished_reason: 'error' });
  process.stderr.write('error: invalid model selection\\n');
  process.exit(1);
} else if (text === 'failed') {
  result({ status: 'ERROR', response: '', error: 'conversation "chat-1" not found', finished_reason: 'error' });
  process.exit(1);
} else if (text === 'partial then exit') {
  words(1, 'ACTIVE', 'Half an answer.');
  process.stderr.write('connection reset\\n');
  process.exit(2);
} else if (text === 'signed out') {
  process.stderr.write('Error: Please sign in to continue. Launch the CLI without arguments to sign in.\\n');
  process.exit(1);
}
`;

/** `opencode run --format json` lines, chosen by the message (read from stdin). */
const FAKE_OPENCODE = `
${SAY}
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { text += chunk; });
process.stdin.on('end', () => {
  const at = (type, more) => say({ type, timestamp: 1, sessionID: 'ses_open1', ...more });
  if (text === 'reply') {
    at('step_start', { part: { type: 'step-start' } });
    process.stdout.write('not json at all\\n');
    at('text', { part: { type: 'text', text: 'Looking.', time: { start: 1, end: 2 } } });
    at('tool_use', { part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls -la', description: 'List' } } } });
    at('tool_use', { part: { type: 'tool', tool: 'todowrite', state: { status: 'completed', input: { todos: [] } } } });
    at('tool_use', { part: { type: 'tool', tool: 'edit', state: { status: 'error', input: { filePath: '/work/shop/cart.ts' }, error: 'no match' } } });
    at('text', { part: { type: 'text', text: 'Fixed it.', time: { start: 3, end: 4 } } });
    at('step_finish', { part: { type: 'step-finish', reason: 'stop' } });
    process.exit(0);
  } else if (text.startsWith('args')) {
    at('text', { part: { type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD, stdin: text }) } });
    process.exit(0);
  } else if (text === 'failed') {
    at('error', { error: { name: 'ProviderAuthError', data: { providerID: 'anthropic', message: 'No API key for anthropic.' } } });
    process.exit(1);
  } else if (text === 'error then exit 0') {
    at('error', { error: { name: 'UnknownError' } });
    process.exit(0);
  } else if (text === 'stderr only') {
    process.stderr.write('Error: Session not found\\n');
    process.exit(1);
  }
});
`;

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-runners-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  for (const [name, source] of [
    ['cursor-agent', FAKE_CURSOR],
    ['copilot', FAKE_COPILOT],
    ['gemini', FAKE_GEMINI],
    ['opencode', FAKE_OPENCODE],
    ['agy', FAKE_AGY],
  ] as const) {
    const script = join(bin, name);
    writeFileSync(script, `#!${process.execPath}\n${source}`);
    chmodSync(script, 0o755);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (): NodeJS.ProcessEnv => ({ PATH: `relative/bin:${bin}` });

/** A fresh id, as the page makes for a new chat. */
const NEW_ID = '3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b';
const MODES = ['ask', 'edits', 'full', 'plan'] as const;

const request = (vendor: string, text: string, more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 'chat-1',
  vendor,
  cwd,
  text,
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
});

/** Run one send to its end, and the events it streamed. */
function runToEnd(vendor: string, text: string, more: Partial<ThreadSendRequest> = {}, usage?: RunUsage): Promise<ThreadRunEvent[]> {
  let n = 0;
  const runs = new ThreadRuns({ env: env(), newRunId: () => `run-${++n}`, ...(usage === undefined ? {} : { usage }) });
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request(vendor, text, more), (event) => {
      events.push(event);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

/** The argv, folder (and stdin) the fake printed, from its first text event. */
function argsSeen(events: ThreadRunEvent[]): { argv: string[]; cwd: string; pwd?: string; stdin?: string } {
  const first = events.find((event) => event.kind === 'text');
  if (first?.kind !== 'text') throw new Error(`no text in ${JSON.stringify(events)}`);
  return JSON.parse(first.text) as { argv: string[]; cwd: string; pwd?: string; stdin?: string };
}

const doneError = (events: ThreadRunEvent[]): string | undefined => {
  const last = events.at(-1);
  return last?.kind === 'done' ? last.error : undefined;
};

/** A checked send, for the argv builders. */
const checked = (more: Partial<CheckedSend> = {}): CheckedSend => ({
  id: 'chat-1',
  vendor: 'x',
  cwd: '/work/shop',
  text: '-p --yolo',
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
  images: more.images ?? [],
});

const at = { runId: 'run-1', threadId: 'chat-1' };
const atNew = { runId: 'run-1', threadId: NEW_ID };

describe('Cursor', () => {
  it('maps its stream-json lines: session, text, tools once each, then done', async () => {
    expect(await runToEnd('cursor', 'reply', { id: NEW_ID, newChat: true })).toEqual([
      { ...atNew, kind: 'session', sessionId: 'cursor-chat-1' },
      { ...atNew, kind: 'text-delta', key: 'cursor:0', text: 'Look' },
      { ...atNew, kind: 'text-delta', key: 'cursor:0', text: 'ing.' },
      { ...atNew, kind: 'text', text: 'Looking.', replaces: ['cursor:0'] },
      { ...atNew, kind: 'tool', name: 'Shell', detail: 'ls -la src' },
      { ...atNew, kind: 'tool', name: 'Edit', detail: '/work/shop/cart.ts' },
      { ...atNew, kind: 'tool', name: 'harbor_get_knowledge', detail: 'harbor harbor_get_knowledge' },
      { ...atNew, kind: 'tool', name: 'Glob', detail: '**/*.ts' },
      { ...atNew, kind: 'text-delta', key: 'cursor:1', text: 'Ha' },
      { ...atNew, kind: 'text-delta', key: 'cursor:1', text: 'Ha' },
      { ...atNew, kind: 'text-delta', key: 'cursor:1', text: ', fixed.' },
      { ...atNew, kind: 'text', text: 'HaHa, fixed.', replaces: ['cursor:1'] },
      { ...atNew, kind: 'done', ok: true },
    ]);
  });

  it('keeps the tokens of a run whose words streamed, once, from its result', async () => {
    const noted: unknown[] = [];
    const usage = { note: (...args: unknown[]) => noted.push(args) } as unknown as RunUsage;
    await runToEnd('cursor', 'reply', { id: NEW_ID, newChat: true }, usage);
    expect(noted).toEqual([
      ['cursor', 'cursor-chat-1', expect.objectContaining({ model: 'Auto', input: 900, output: 40, cacheRead: 100, cacheWrite: 0 })],
    ]);
  });

  it('resumes the chat in its folder with the exact words for each mode, and says no session', async () => {
    const expected: Record<RunMode, string[]> = { ask: ['--mode', 'ask'], edits: [], full: ['--force'], plan: ['--mode', 'plan'] };
    for (const mode of MODES) {
      const events = await runToEnd('cursor', 'args', { mode });
      expect(events.some((event) => event.kind === 'session'), mode).toBe(false);
      const seen = argsSeen(events);
      expect(seen.argv, mode).toEqual(['-p', '--output-format', 'stream-json', '--stream-partial-output', '--resume=chat-1', ...expected[mode], '--', 'args']);
      expect(seen.cwd).toBe(cwd);
    }
  });

  it("starts a new chat without an id, with the model, and says the id Cursor gave it", async () => {
    for (const mode of MODES) {
      const events = await runToEnd('cursor', 'args', { id: NEW_ID, newChat: true, mode, model: 'sonnet-4' });
      expect(events[0]).toEqual({ ...atNew, kind: 'session', sessionId: 'from-cursor' });
      const seen = argsSeen(events);
      expect(seen.argv.slice(0, 6), mode).toEqual(['-p', '--output-format', 'stream-json', '--stream-partial-output', '--model', 'sonnet-4']);
      expect(seen.argv.slice(-2)).toEqual(['--', 'args']);
      expect(seen.argv.join(' ')).not.toContain(NEW_ID);
    }
  });

  it('says the end of stderr when it exits without a result', async () => {
    expect(doneError(await runToEnd('cursor', 'stderr only'))).toBe('Workspace Trust Required');
  });

  it('keeps a repeated word ("ha" then "ha") when the result says both were deltas, and still reads a lone flush', () => {
    const words = (text: string): string =>
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id: 's', timestamp_ms: 1 });
    const result = (text: string): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text });
    const read = (lines: string[]): unknown[] => {
      const state = newCursorLineState();
      return lines.flatMap((line) => readCursorLine(line, state)).filter((event) => event.kind === 'text');
    };
    expect(read([words('ha'), words('ha'), result('haha')])).toEqual([{ kind: 'text', text: 'haha', replaces: ['cursor:0'] }]);
    // One delta, then its flush: the words once.
    expect(read([words('Done.'), words('Done.'), result('Done.')])).toEqual([{ kind: 'text', text: 'Done.', replaces: ['cursor:0'] }]);
  });

  it('reads an error result, and keeps the message last after --', () => {
    expect(readCursorLine(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }), newCursorLineState())).toEqual([
      { kind: 'done', ok: false, error: 'Cursor stopped: error_max_turns.' },
    ]);
    expect(cursorArgs(checked()).slice(-2)).toEqual(['--', '-p --yolo']);
  });
});

describe('GitHub Copilot', () => {
  it('maps its JSONL events: page id first, its text, its tools (not report_intent or a sub-agent), then done', async () => {
    expect(await runToEnd('copilot', 'reply', { id: NEW_ID, newChat: true })).toEqual([
      { ...atNew, kind: 'session', sessionId: NEW_ID },
      { ...atNew, kind: 'text', text: 'Looking.' },
      { ...atNew, kind: 'tool', name: 'Shell', detail: 'npm test' },
      { ...atNew, kind: 'tool', name: 'Edit', detail: '/work/shop/cart.ts' },
      { ...atNew, kind: 'tool', name: 'harbor_get_knowledge', detail: 'harbor harbor_get_knowledge' },
      { ...atNew, kind: 'text-delta', key: 'copilot:m4', text: 'Fixed ' },
      { ...atNew, kind: 'text-delta', key: 'copilot:m4', text: 'it.' },
      { ...atNew, kind: 'text', text: 'Fixed it.', replaces: ['copilot:m4'] },
      { ...atNew, kind: 'done', ok: true },
    ]);
  });

  it('resumes the chat with the exact words for each mode', async () => {
    const expected: Record<RunMode, string[]> = {
      ask: ['--deny-tool=shell', '--deny-tool=write'],
      edits: ['--allow-tool=write'],
      full: ['--allow-all'],
      // No checked headless plan mode: read-only as ask, and the message asks for a plan.
      plan: ['--deny-tool=shell', '--deny-tool=write'],
    };
    for (const mode of MODES) {
      const events = await runToEnd('copilot', 'args', { mode });
      expect(events.some((event) => event.kind === 'session'), mode).toBe(false);
      const seen = argsSeen(events);
      const prompt = mode === 'plan' ? `--prompt=args\n\n${PLAN_NOTE}` : '--prompt=args';
      expect(seen.argv, mode).toEqual(['--output-format', 'json', '--stream=on', '--resume=chat-1', ...expected[mode], prompt]);
      expect(seen.cwd).toBe(cwd);
    }
  });

  it('starts a new chat under the page id, with the model', async () => {
    const events = await runToEnd('copilot', 'args', { id: NEW_ID, newChat: true, mode: 'edits', model: 'gpt-5' });
    expect(events.filter((event) => event.kind === 'session')).toEqual([{ ...atNew, kind: 'session', sessionId: NEW_ID }]);
    expect(argsSeen(events).argv).toEqual([
      '--output-format',
      'json',
      '--stream=on',
      `--session-id=${NEW_ID}`,
      '--model',
      'gpt-5',
      '--allow-tool=write',
      '--prompt=args',
    ]);
  });

  it("says the session error when the result's exit code is not 0, else the end of stderr", async () => {
    expect(doneError(await runToEnd('copilot', 'failed'))).toBe('You are not signed in to Copilot.');
    expect(doneError(await runToEnd('copilot', 'stderr only'))).toBe('Error: Model "x" from --model flag is not available.');
    expect(readCopilotLine(JSON.stringify({ type: 'result', exitCode: 1 }), newCopilotLineState())).toEqual([
      { kind: 'done', ok: false, error: 'GitHub Copilot stopped: the run failed.' },
    ]);
  });

  it('joins the message to --prompt=, so it is never read as a flag', () => {
    expect(copilotArgs(checked()).at(-1)).toBe('--prompt=-p --yolo');
  });
});

describe('Gemini CLI', () => {
  it('maps its stream-json lines: page id first, text as it comes and then whole between tools, then done', async () => {
    expect(await runToEnd('gemini', 'reply', { id: NEW_ID, newChat: true })).toEqual([
      { ...atNew, kind: 'session', sessionId: NEW_ID },
      { ...atNew, kind: 'text-delta', key: 'gemini:0', text: 'Look' },
      { ...atNew, kind: 'text-delta', key: 'gemini:0', text: 'ing.' },
      { ...atNew, kind: 'text', text: 'Looking.', replaces: ['gemini:0'] },
      { ...atNew, kind: 'tool', name: 'Shell', detail: 'ls -la' },
      { ...atNew, kind: 'tool', name: 'Edit', detail: '/work/shop/cart.ts' },
      { ...atNew, kind: 'text-delta', key: 'gemini:1', text: 'Fixed ' },
      { ...atNew, kind: 'text-delta', key: 'gemini:1', text: 'it.' },
      { ...atNew, kind: 'text', text: 'Fixed it.', replaces: ['gemini:1'] },
      { ...atNew, kind: 'done', ok: true },
    ]);
  });

  it('resumes the chat by its id with the exact words for each mode', async () => {
    const expected: Record<RunMode, string> = { ask: 'plan', edits: 'auto_edit', full: 'yolo', plan: 'plan' };
    for (const mode of MODES) {
      const events = await runToEnd('gemini', 'args', { mode });
      expect(events.some((event) => event.kind === 'session'), mode).toBe(false);
      const seen = argsSeen(events);
      expect(seen.argv, mode).toEqual(['--output-format', 'stream-json', '--resume=chat-1', `--approval-mode=${expected[mode]}`, '--prompt=args']);
      expect(seen.cwd).toBe(cwd);
    }
  });

  it('starts a new chat under the page id, with the model', async () => {
    const events = await runToEnd('gemini', 'args', { id: NEW_ID, newChat: true, mode: 'full', model: 'gemini-2.5-pro' });
    expect(events[0]).toEqual({ ...atNew, kind: 'session', sessionId: NEW_ID });
    expect(argsSeen(events).argv).toEqual([
      '--output-format',
      'stream-json',
      `--session-id=${NEW_ID}`,
      '--model',
      'gemini-2.5-pro',
      '--approval-mode=yolo',
      '--prompt=args',
    ]);
  });

  it("says the result's error, else the last error line", async () => {
    expect(doneError(await runToEnd('gemini', 'failed'))).toBe('[API Error: Quota exceeded.]');
    expect(doneError(await runToEnd('gemini', 'error no words'))).toBe('Invalid stream.');
    expect(readGeminiLine(JSON.stringify({ type: 'result', status: 'error' }), newGeminiLineState())).toEqual([
      { kind: 'done', ok: false, error: 'Gemini CLI stopped: the run failed.' },
    ]);
  });

  it('still shows the text it had when it exits without a result, then the end of stderr', async () => {
    expect(await runToEnd('gemini', 'partial then exit')).toEqual([
      { ...at, kind: 'text-delta', key: 'gemini:0', text: 'Half an answer.' },
      { ...at, kind: 'text', text: 'Half an answer.', replaces: ['gemini:0'] },
      { ...at, kind: 'done', ok: false, error: 'Gemini CLI is not running in a trusted directory.' },
    ]);
  });

  it('says in plain words that Gemini CLI does not trust the folder, never to skip its check', async () => {
    expect(doneError(await runToEnd('gemini', 'untrusted'))).toBe(
      'Gemini CLI does not trust this folder yet. Open the folder in Gemini CLI once (run `gemini` there and trust it), then send again.'
    );
  });

  it('names no chat when it refuses a new one before printing anything', async () => {
    const events = await runToEnd('gemini', 'untrusted', { id: NEW_ID, newChat: true });
    // Before, the page id went out as the chat's at once, and the page opened a chat Gemini never made.
    expect(events.some((event) => event.kind === 'session')).toBe(false);
    expect(events.at(-1)).toMatchObject({ kind: 'done', ok: false });
  });

  it('joins the message to --prompt=, so it is never read as a flag', () => {
    expect(geminiArgs(checked()).at(-1)).toBe('--prompt=-p --yolo');
  });
});

describe('Antigravity', () => {
  it('maps its stream-json lines: its own chat id, words as they come and then whole, tools once, what it was denied, then done', async () => {
    expect(await runToEnd('antigravity', 'reply', { id: NEW_ID, newChat: true })).toEqual([
      { ...atNew, kind: 'session', sessionId: 'agy-chat-1' },
      { ...atNew, kind: 'text-delta', key: 'antigravity:1', text: 'Look' },
      { ...atNew, kind: 'text-delta', key: 'antigravity:1', text: 'ing.\n' },
      { ...atNew, kind: 'text', text: 'Looking.\n', replaces: ['antigravity:1'] },
      { ...atNew, kind: 'tool', name: 'Shell', detail: 'ls -la' },
      { ...atNew, kind: 'tool', name: 'Edit', detail: '/work/shop/cart.ts' },
      { ...atNew, kind: 'text-delta', key: 'antigravity:6', text: 'Fixed ' },
      { ...atNew, kind: 'text-delta', key: 'antigravity:6', text: 'it.\n' },
      { ...atNew, kind: 'text', text: 'Fixed it.\n', replaces: ['antigravity:6'] },
      {
        ...atNew,
        kind: 'text',
        text: 'Antigravity was not allowed to use Edit in this mode. Pick a mode that allows it and send again.',
      },
      { ...atNew, kind: 'done', ok: true },
    ]);
  });

  it('resumes the chat by its id with the exact words for each mode', async () => {
    const expected: Record<RunMode, string[]> = {
      ask: [],
      plan: ['--mode', 'plan'],
      edits: ['--mode', 'accept-edits'],
      full: ['--dangerously-skip-permissions'],
    };
    for (const mode of MODES) {
      const events = await runToEnd('antigravity', 'args', { mode });
      const seen = argsSeen(events);
      expect(seen.argv, mode).toEqual(['-p', 'args', '--output-format', 'stream-json', '--conversation', 'chat-1', ...expected[mode]]);
      expect(seen.cwd).toBe(cwd);
    }
  });

  it('starts a new chat with no id of its own, with the model, and hears the id Antigravity gives it', async () => {
    const events = await runToEnd('antigravity', 'args', { id: NEW_ID, newChat: true, mode: 'edits', model: 'gemini-4-neon-high' });
    expect(events[0]).toEqual({ ...atNew, kind: 'session', sessionId: 'agy-chat-1' });
    expect(argsSeen(events).argv).toEqual(['-p', 'args', '--output-format', 'stream-json', '--model', 'gemini-4-neon-high', '--mode', 'accept-edits']);
  });

  it('says an unknown model in one plain line, and any other error as Antigravity said it', async () => {
    expect(doneError(await runToEnd('antigravity', 'unknown model'))).toBe(
      'Antigravity does not know this model. Pick another one from the list, then send again.'
    );
    // A chat Antigravity does not have (1.5.31 said "conversation <id> not found", 1.5.32
    // "trajectory not found"): said in plain words, with the way on.
    const noChat =
      'Antigravity has no saved chat under this id: it never started, or Antigravity no longer keeps it. Send your message from New chat to start it again.';
    expect(doneError(await runToEnd('antigravity', 'failed'))).toBe(noChat);
    const error = (text: string): unknown =>
      readAntigravityLine(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: text } }), newAntigravityLineState());
    expect(error('failed to send message: not_found: trajectory not found: 0caf1bd9-a6d3-4e68-b717-2b2408633d24: not found')).toEqual([
      { kind: 'done', ok: false, error: noChat },
    ]);
    // The same said on stderr, by a run that exits with no result line.
    expect(antigravityRefusal('E1216 session.go:234] Print mode: SendUserMessage failed: not_found: trajectory not found: x: not found')).toBe(noChat);
    expect(error('quota exceeded\nretry later')).toEqual([{ kind: 'done', ok: false, error: 'quota exceeded' }]);
    expect(readAntigravityLine(JSON.stringify({ event: 'result', result: { status: 'ERROR' } }), newAntigravityLineState())).toEqual([
      { kind: 'done', ok: false, error: 'Antigravity stopped: the run failed.' },
    ]);
  });

  it('still shows the words it had when it exits without a result', async () => {
    const events = await runToEnd('antigravity', 'partial then exit');
    expect(events.slice(0, 2)).toEqual([
      { ...at, kind: 'text-delta', key: 'antigravity:1', text: 'Half an answer.' },
      { ...at, kind: 'text', text: 'Half an answer.', replaces: ['antigravity:1'] },
    ]);
    expect(events.at(-1)).toMatchObject({ kind: 'done', ok: false });
  });

  it('says in plain words that Antigravity is not signed in, and how to sign in', async () => {
    expect(doneError(await runToEnd('antigravity', 'signed out'))).toBe(
      'Antigravity is not signed in. Run `agy` in a terminal once and sign in with your Google account, then send again.'
    );
  });

  it('shows a subagent it starts as an agent, named by its role', () => {
    const state = newAntigravityLineState();
    const parameters = { Prompt: 'Audit the SEO mechanisms.', Role: 'SEO Mechanisms Auditor', TypeName: 'research' };
    const line = (stepState: string): string =>
      JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'c', step_index: 17, state: stepState, step_type: 'tool', tool_name: 'invoke_subagent', tool_info: { name: 'invoke_subagent', parameters } },
      });
    expect(readAntigravityLine(line('ACTIVE'), state)).toEqual([{ kind: 'tool', name: 'Agent', detail: 'SEO Mechanisms Auditor' }]);
    // Its end adds no second line.
    expect(readAntigravityLine(line('DONE'), state).filter((event) => event.kind === 'tool')).toEqual([]);
  });

  it('passes the tokens a turn used, its input without the cache reads', () => {
    const state = newAntigravityLineState();
    readAntigravityLine(JSON.stringify({ event: 'init', conversation_id: 'c', init: { model: 'gemini-4-neon-low' } }), state);
    const events = readAntigravityLine(
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 15308, output_tokens: 720, thinking_tokens: 308, cache_read_tokens: 17214 } } }),
      state
    );
    expect(events).toEqual([
      { kind: 'usage', tokens: { input: 15308, output: 720, cacheRead: 17214, cacheWrite: 0 }, model: 'gemini-4-neon-low' },
      { kind: 'done', ok: true },
    ]);
  });

  it('puts the message right after -p, so it is never read as a flag', () => {
    expect(antigravityArgs(checked()).slice(0, 2)).toEqual(['-p', '-p --yolo']);
  });

  it("adds each image's folder to its workspace once, so its file reader may open them", () => {
    const args = antigravityArgs(checked({ images: ['/kept/a/one.png', '/kept/a/two.png', '/kept/b/three.png'] }));
    expect(args.slice(-4)).toEqual(['--add-dir', '/kept/a', '--add-dir', '/kept/b']);
  });
});

describe('OpenCode', () => {
  it('maps its JSON lines: session once, text, tools, and a clean exit as done', async () => {
    expect(await runToEnd('opencode', 'reply', { id: NEW_ID, newChat: true })).toEqual([
      { ...atNew, kind: 'session', sessionId: 'ses_open1' },
      { ...atNew, kind: 'text', text: 'Looking.' },
      { ...atNew, kind: 'tool', name: 'Shell', detail: 'ls -la' },
      { ...atNew, kind: 'tool', name: 'Edit', detail: '/work/shop/cart.ts' },
      { ...atNew, kind: 'text', text: 'Fixed it.' },
      { ...atNew, kind: 'done', ok: true },
    ]);
  });

  it('resumes the session in the folder with the exact words for each mode, the message on stdin', async () => {
    const expected: Record<RunMode, string[]> = { ask: ['--agent', 'plan'], edits: [], full: ['--auto'], plan: ['--agent', 'plan'] };
    const text = 'args: "quoted" and -p --yolo';
    for (const mode of MODES) {
      const events = await runToEnd('opencode', text, { mode });
      expect(events.some((event) => event.kind === 'session'), mode).toBe(false);
      const seen = argsSeen(events);
      expect(seen.argv, mode).toEqual(['run', '--format', 'json', '--session=chat-1', ...expected[mode]]);
      expect(seen.stdin).toBe(text);
      expect(seen.cwd).toBe(cwd);
      // OpenCode reads its folder from PWD; 2.x refuses the old --dir flag.
      expect(seen.pwd).toBe(cwd);
    }
  });

  it('starts a new session with the model, and says the id OpenCode gave it', async () => {
    const events = await runToEnd('opencode', 'args', { id: NEW_ID, newChat: true, mode: 'edits', model: 'anthropic/claude-sonnet-4-5' });
    expect(events[0]).toEqual({ ...atNew, kind: 'session', sessionId: 'ses_open1' });
    expect(argsSeen(events).argv).toEqual(['run', '--format', 'json', '--model', 'anthropic/claude-sonnet-4-5']);
  });

  it("says the error's message, even when it exits 0 after one, else the end of stderr", async () => {
    expect(doneError(await runToEnd('opencode', 'failed'))).toBe('No API key for anthropic.');
    expect(doneError(await runToEnd('opencode', 'error then exit 0'))).toBe('UnknownError');
    expect(doneError(await runToEnd('opencode', 'stderr only'))).toBe('Error: Session not found');
  });

  it("reads a 2.x error's message, else its type, so the page never says it stopped without a reply", () => {
    const failed = (error: unknown): string => {
      const state = newOpenCodeLineState();
      readOpenCodeLine(JSON.stringify({ type: 'error', sessionID: 's', error }), state);
      return state.lastError;
    };
    expect(failed({ type: 'provider.no-route', message: 'Model unavailable: x/y' })).toBe('Model unavailable: x/y');
    expect(failed({ type: 'provider.no-route' })).toBe('provider.no-route');
    expect(failed({ name: 'APIError', data: { message: 'No API key for anthropic.' } })).toBe('No API key for anthropic.');
  });

  it('never puts the message in its words', () => {
    expect(opencodeArgs(checked()).join(' ')).not.toContain('--yolo');
    const state = newOpenCodeLineState();
    expect(readOpenCodeLine('[1]', state)).toEqual([]);
    expect(readOpenCodeLine(JSON.stringify({ type: 'step_start', sessionID: 's' }), state)).toEqual([{ kind: 'session', sessionId: 's' }]);
    expect(readOpenCodeLine(JSON.stringify({ type: 'step_start', sessionID: 's' }), state)).toEqual([]);
  });
});

describe('a missing agent', () => {
  it('says which agent is not installed, and never looks in a relative folder', () => {
    const runs = new ThreadRuns({ env: { PATH: `.:relative:${cwd}` } });
    const names: Record<string, string> = { cursor: 'Cursor', copilot: 'GitHub Copilot', gemini: 'Gemini CLI', opencode: 'OpenCode' };
    for (const [vendor, name] of Object.entries(names)) {
      expect(runs.send(request(vendor, 'hi'), () => undefined)).toEqual({
        ok: false,
        error: `${name} is not installed on this Mac, or not on the PATH Harbor runs with.`,
      });
    }
  });

  it('turns a second send away in a running chat, naming the agent', async () => {
    const runs = new ThreadRuns({ env: env() });
    const done = new Promise<void>((resolve) => {
      runs.send(request('gemini', 'reply'), (event) => {
        if (event.kind === 'done') resolve();
      });
    });
    expect(runs.send(request('gemini', 'again'), () => undefined)).toEqual({ ok: false, error: 'Gemini CLI is still answering in this chat.' });
    await done;
  });
});

describe('a save to Harbor, in any agent', () => {
  const saved = { text: 'The cart tests need a seeded DB.', type: 'GOTCHA' };
  const input = { kind: 'gotcha', content: ' The cart tests need a seeded DB. ' };
  const staged = 'Recorded as #lrn_002d (GOTCHA): staged for review on the /review page of the Harbor web app.';

  it('knows the save tool by every name an agent gives it, and no other tool', () => {
    for (const name of ['mcp__harbor__harbor_record_learning', 'harbor_record_learning', 'harbor_harbor_record_learning']) {
      expect(isHarborSaveTool(name)).toBe(true);
    }
    for (const name of ['harbor_get_knowledge', 'my_harbor_record_learnings', 'record_learning']) {
      expect(isHarborSaveTool(name)).toBe(false);
    }
  });

  it('reads the words and type off the input, as an object or as JSON text, and nothing without words', () => {
    expect(harborSaveOf('harbor_record_learning', input, 'c1')).toEqual({ call: 'c1', ...saved });
    expect(harborSaveOf('harbor_record_learning', JSON.stringify(input), '')).toEqual({ call: null, ...saved });
    expect(harborSaveOf('harbor_record_learning', { content: '  ' }, 'c1')).toBeNull();
    expect(harborSaveOf('Bash', input, 'c1')).toBeNull();
  });

  it("reads Harbor's answer: the id, whether it is live, and nothing saved when it gave no id", () => {
    expect(harborSaveResult(staged)).toEqual({ ref: 'lrn_002d', live: false });
    expect(harborSaveResult([{ type: 'text', text: 'Recorded as #lrn_a3f1 (CONVENTION): saved to Harbor (live now, recalled in its Space).' }])).toEqual({
      ref: 'lrn_a3f1',
      live: true,
    });
    expect(harborSaveResult({ content: 'Recorded as #lrn_a3f1 (CONVENTION): NOT live: it contradicts a rule already in Harbor' })).toEqual({
      ref: 'lrn_a3f1',
      live: false,
    });
    expect(harborSaveResult("Kept as the user's private preference (pref_ab12): not reviewed and not shared.")).toEqual({ ref: 'pref_ab12', live: true });
    for (const text of ['Already in Harbor: reinforced the existing rule (atom_1).', 'Failed to record learning: HTTP 500', 'Not recorded: a reviewer dismissed this exact learning', '']) {
      expect(harborSaveResult(text)).toEqual({ ref: null, live: false });
    }
  });

  it('Gemini CLI: the save from its tool_use, the answer from its tool_result', () => {
    const state = newGeminiLineState();
    expect(readGeminiLine(JSON.stringify({ type: 'tool_use', tool_name: 'harbor__harbor_record_learning', tool_id: 'g1', parameters: input }), state)).toEqual([
      { kind: 'tool', name: 'harbor__harbor_record_learning', detail: 'harbor__harbor_record_learning', saved: { call: 'g1', ...saved } },
    ]);
    expect(readGeminiLine(JSON.stringify({ type: 'tool_result', tool_id: 'g1', status: 'success', output: staged }), state)).toEqual([
      { kind: 'harbor-saved', call: 'g1', ref: 'lrn_002d', live: false },
    ]);
  });

  it('OpenCode: the save and its answer from one finished tool part', () => {
    const line = {
      type: 'tool_use',
      sessionID: 'oc-1',
      part: { tool: 'harbor_harbor_record_learning', callID: 'o1', state: { status: 'completed', input, output: staged } },
    };
    expect(readOpenCodeLine(JSON.stringify(line), newOpenCodeLineState()).slice(1)).toEqual([
      { kind: 'tool', name: 'harbor_harbor_record_learning', detail: 'harbor_harbor_record_learning', saved: { call: 'o1', ...saved } },
      { kind: 'harbor-saved', call: 'o1', ref: 'lrn_002d', live: false },
    ]);
  });

  it('GitHub Copilot: the save as it starts, the answer as it completes', () => {
    const state = newCopilotLineState();
    const start = { toolCallId: 'p1', toolName: 'harbor-harbor_record_learning', mcpServerName: 'harbor', mcpToolName: 'harbor_record_learning', arguments: input };
    expect(readCopilotLine(JSON.stringify({ type: 'tool.execution_start', data: start }), state)).toEqual([
      { kind: 'tool', name: 'harbor_record_learning', detail: 'harbor harbor_record_learning', saved: { call: 'p1', ...saved } },
    ]);
    expect(readCopilotLine(JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'p1', success: true, result: { content: staged } } }), state)).toEqual([
      { kind: 'harbor-saved', call: 'p1', ref: 'lrn_002d', live: false },
    ]);
  });

  it('Cursor: the save once, as it starts, and the answer when it completes', () => {
    const state = newCursorLineState();
    const call = (subtype: string, more: Record<string, unknown> = {}): string =>
      JSON.stringify({
        type: 'tool_call',
        subtype,
        call_id: 'k1',
        tool_call: { mcpToolCall: { args: { toolName: 'harbor_record_learning', providerIdentifier: 'harbor', args: input }, ...more } },
      });
    expect(readCursorLine(call('started'), state)).toEqual([
      { kind: 'tool', name: 'harbor_record_learning', detail: 'harbor harbor_record_learning', saved: { call: 'k1', ...saved } },
    ]);
    expect(readCursorLine(call('completed', { result: { success: { content: [{ text: { text: staged } }] } } }), state)).toEqual([
      { kind: 'harbor-saved', call: 'k1', ref: 'lrn_002d', live: false },
    ]);
  });
});
