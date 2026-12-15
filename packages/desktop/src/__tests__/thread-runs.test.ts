// The box under a thread: sending to the agent and streaming its reply back.
// `claude` and `codex` are fakes on a scratch PATH, so no test ever runs a real
// agent, reads a real session, or touches the real ~/.claude or ~/.codex.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities, type RunMode, type ThreadRunEvent, type ThreadSendRequest } from '../bridge.js';
import type { RunUsage } from '../run-usage.js';
import { fakeClaude } from './_fake-claude.js';
import {
  CLAUDE_MISSING,
  checkSendRequest,
  claudeLineReader,
  claudeOnPath,
  CODEX_MISSING,
  codexOnPath,
  newCodexLineState,
  PLAN_NOTE,
  readCodexLine,
  readStreamLine,
  STILL_ANSWERING,
  STOPPED,
  ThreadRuns,
  toolDetail,
} from '../thread-runs.js';

/** What the fake prints, chosen by the message it reads on stdin (`fakeClaude`). */
const FAKE_CLAUDE = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const assistant = (content) => say({ type: 'assistant', message: { role: 'assistant', content } });
if (text === 'reply') {
  say({ type: 'system', subtype: 'init', session_id: 's1' });
  process.stdout.write('not json at all\\n');
  assistant([{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la\\n  src' } }]);
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a b' }] } });
  assistant([{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/work/shop/cart.ts' } }]);
  assistant([{ type: 'tool_use', id: 't3', name: 'TodoWrite', input: { todos: [] } }]);
  // The last line comes in two pieces. Claude Code stays up until its stdin closes, so
  // the line ends with its newline, as every stream-json line does.
  const last = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed it.' });
  assistant([{ type: 'text', text: 'Fixed it.' }]);
  process.stdout.write(last.slice(0, 20));
  setTimeout(() => process.stdout.write(last.slice(20) + '\\n'), 30);
} else if (text === 'partial') {
  // --include-partial-messages: each API stream event, then the whole message per block.
  const ev = (event, more = {}) => say({ type: 'stream_event', event, session_id: 's1', parent_tool_use_id: null, uuid: 'u', ...more });
  const whole = (id, content) => say({ type: 'assistant', message: { id, role: 'assistant', content, usage: { input_tokens: 5, output_tokens: 7 } } });
  say({ type: 'system', subtype: 'init', session_id: 's1', apiKeySource: 'none' });
  ev({ type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 5, output_tokens: 1 } } });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, { api_message_id: 'msg_1' });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Hmm.' } }, { api_message_id: 'msg_1' });
  ev({ type: 'content_block_stop', index: 0 }, { api_message_id: 'msg_1' });
  ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, { api_message_id: 'msg_1' });
  ev({ type: 'ping' });
  for (const piece of ['Fix', 'ing', ' it.']) ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: piece } }, { api_message_id: 'msg_1' });
  ev({ type: 'content_block_stop', index: 1 }, { api_message_id: 'msg_1' });
  whole('msg_1', [{ type: 'text', text: 'Fixing it.' }]);
  ev({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} } }, { api_message_id: 'msg_1' });
  ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } }, { api_message_id: 'msg_1' });
  ev({ type: 'content_block_stop', index: 2 }, { api_message_id: 'msg_1' });
  whole('msg_1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]);
  ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }, { api_message_id: 'msg_1' });
  ev({ type: 'message_stop' }, { api_message_id: 'msg_1' });
  say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a b' }] } });
  // A sub-agent's words are not the reply.
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub-agent words' } }, { parent_tool_use_id: 't1' });
  // A stream cut off and retried: its words go, and the retry streams anew.
  ev({ type: 'message_start', message: { id: 'msg_2' } });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { api_message_id: 'msg_2' });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Do' } }, { api_message_id: 'msg_2' });
  ev({ type: 'content_block_stop', index: 0 }, { api_message_id: 'msg_2' });
  ev({ type: 'message_stop' }, { api_message_id: 'msg_2', abandoned_blocks: { api_message_id: 'msg_2', from_block_index: 0 } });
  // Two text blocks one after the other, joined into one whole line.
  ev({ type: 'message_start', message: { id: 'msg_3' } });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { api_message_id: 'msg_3' });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }, { api_message_id: 'msg_3' });
  ev({ type: 'content_block_stop', index: 0 }, { api_message_id: 'msg_3' });
  ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: ' Really' } }, { api_message_id: 'msg_3' });
  ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '.' } }, { api_message_id: 'msg_3' });
  ev({ type: 'content_block_stop', index: 1 }, { api_message_id: 'msg_3' });
  whole('msg_3', [{ type: 'text', text: 'Done. Really.' }]);
  ev({ type: 'message_stop' }, { api_message_id: 'msg_3' });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done. Really.', usage: { input_tokens: 10, output_tokens: 30 } });
} else if (text === 'left-off') {
  assistant([{ type: 'text', text: process.env.HARBOR_LEFT_OFF ?? 'unset' }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: '' });
} else if (text === 'args') {
  assistant([{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin }) }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: '' });
} else if (text.startsWith('/compact')) {
  // Claude Code runs /compact itself in print mode: no model words, a boundary, and the
  // result line says what happened. The argv goes to a file in the (scratch) folder.
  require('node:fs').writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));
  require('node:fs').writeFileSync('stdin.json', stdin);
  say({ type: 'system', subtype: 'init', session_id: 's1', slash_commands: ['clear', 'compact', 'context', 'usage'] });
  say({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 84000 } });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Compacted. 42K tokens freed.' });
} else if (text === 'save') {
  // Harbor's save tool, its answer, and a Bash result that names an lrn_ id it never saved.
  assistant([{ type: 'tool_use', id: 't1', name: 'mcp__harbor__harbor_record_learning', input: { kind: 'GOTCHA', content: 'The cart tests need a seeded DB.' } }]);
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Recorded as #lrn_002d (GOTCHA): staged for review on the /review page of the Harbor web app.' }] }] } });
  assistant([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'grep lrn_ notes.md' } }]);
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'Recorded as #lrn_beef (GOTCHA)' }] } });
  assistant([{ type: 'text', text: 'Saved it.' }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Saved it.' });
} else if (text === 'error result') {
  say({ type: 'result', subtype: 'success', is_error: true, result: 'Credit balance is too low' });
} else if (text === 'stderr only') {
  process.stderr.write('x'.repeat(400) + 'Error: No conversation found with session ID: s1\\n');
  process.exit(1);
} else if (text === 'silent') {
  process.exit(0);
} else if (text === 'hang') {
  assistant([{ type: 'text', text: 'Working.' }]);
  setInterval(() => undefined, 1000);
} else if (text === 'answer then hang') {
  // Answers, then never exits (a Mac that slept mid-turn left Claude Code like this).
  assistant([{ type: 'text', text: 'Done.' }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.' });
  process.on('SIGTERM', () => undefined);
  setInterval(() => undefined, 1000);
} else if (text === 'slow exit') {
  // Answers, then takes a while to exit once its stdin closes (Claude Code's SessionEnd hooks).
  const fs = require('node:fs');
  process.on('SIGTERM', () => { fs.writeFileSync('sigterm', 'yes'); process.exit(143); });
  assistant([{ type: 'text', text: 'Done.' }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.' });
  process.stdin.on('end', () => setTimeout(() => { fs.writeFileSync('session-end', 'yes'); process.exit(0); }, 1500));
  setInterval(() => undefined, 1000);
} else if (text === 'wait') {
  // Answers in two parts: the second when one more line comes in.
  assistant([{ type: 'text', text: 'Working.' }]);
  onLine((later, more) => {
    assistant([{ type: 'text', text: more }]);
    say({ type: 'result', subtype: 'success', is_error: false, result: more });
  });
} else if (text === 'growing') {
  // Words streamed as they are written, then whole, then the agent works on.
  const ev = (event) => say({ type: 'stream_event', event, session_id: 's1', parent_tool_use_id: null, uuid: 'u', api_message_id: 'msg_1' });
  ev({ type: 'message_start', message: { id: 'msg_1' } });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const piece of ['Fix', 'ing', ' it.']) ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
  ev({ type: 'content_block_stop', index: 0 });
  say({ type: 'assistant', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Fixing it.' }] } });
  setInterval(() => undefined, 1000);
} else if (text === 'chatty') {
  // Works on past the run's limit, printing all the while (a long turn, a compaction's thinking).
  const ev = (event) => say({ type: 'stream_event', event, session_id: 's1', parent_tool_use_id: null, uuid: 'u' });
  ev({ type: 'message_start', message: { id: 'm1' } });
  const tick = setInterval(() => ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '.' } }), 50);
  setTimeout(() => {
    clearInterval(tick);
    assistant([{ type: 'text', text: 'Done at last.' }]);
    say({ type: 'result', subtype: 'success', is_error: false, result: 'Done at last.' });
    process.exit(0);
  }, 600);
} else if (text === 'stubborn') {
  process.on('SIGTERM', () => undefined);
  assistant([{ type: 'text', text: 'Working.' }]);
  setInterval(() => undefined, 1000);
} else if (text === 'shell wakes') {
  // Ends its answer while a background shell it started (CI it watches) runs; when the
  // shell finishes, Claude Code takes a turn of its own: no message started it.
  say({ type: 'system', subtype: 'task_started', task_id: 'sh1', task_type: 'local_bash', is_backgrounded: true });
  assistant([{ type: 'text', text: 'Waiting for CI.' }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Waiting for CI.' });
  setTimeout(() => {
    say({ type: 'system', subtype: 'task_notification', task_id: 'sh1', status: 'completed' });
    assistant([{ type: 'text', text: 'CI is green, merging.' }]);
    say({ type: 'result', subtype: 'success', is_error: false, result: 'CI is green, merging.' });
    process.exit(0);
  }, 400);
  setInterval(() => undefined, 1000);
} else if (text.startsWith('background ')) {
  // Ends its answer with a task of its own still working (Claude Code's task events).
  const kind = text.slice('background '.length);
  const type = kind === 'shell' ? 'local_bash' : 'local_agent';
  say({ type: 'system', subtype: 'task_started', task_id: 'bg1', task_type: type, is_backgrounded: true });
  assistant([{ type: 'text', text: 'Researching in the background.' }]);
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Researching in the background.' });
  setTimeout(() => {
    if (kind === 'shell') return;
    say({ type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed' });
    if (kind === 'agent quiet') return;
    const done = () => {
      // The turn Claude Code takes with what the agent found.
      assistant([{ type: 'text', text: 'Found it.' }]);
      say({ type: 'result', subtype: 'success', is_error: false, result: 'Found it.' });
      process.exit(0);
    };
    if (kind === 'agent compacts') {
      // That turn compacts the chat first: one status line, then nothing for longer than the wait.
      say({ type: 'system', subtype: 'status', status: 'compacting', session_id: 's1' });
      setTimeout(() => {
        say({ type: 'system', subtype: 'status', status: null, compact_result: 'success', session_id: 's1' });
        say({ type: 'system', subtype: 'compact_boundary', session_id: 's1', compact_metadata: { trigger: 'auto' } });
        done();
      }, 600);
      return;
    }
    if (kind !== 'agent thinks') return done();
    // That turn thinks a long while first: streamed, but nothing the chat shows.
    const ev = (event) => say({ type: 'stream_event', event, session_id: 's1', parent_tool_use_id: null, uuid: 'u' });
    ev({ type: 'message_start', message: { id: 'm2' } });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    const tick = setInterval(() => ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '.' } }), 50);
    setTimeout(() => { clearInterval(tick); done(); }, 600);
  }, 300);
  setInterval(() => undefined, 1000);
}
`);

/** What the fake Codex prints, chosen by the message it is sent (`codex exec --json` lines). */
const FAKE_CODEX = `
const text = process.argv[process.argv.length - 1];
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (text === 'reply') {
  say({ type: 'thread.started', thread_id: '0199a213-81c0-7800-8aa1-bbab2a035a53' });
  say({ type: 'turn.started' });
  process.stdout.write('not json at all\\n');
  say({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'Thinking about it.' } });
  say({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: '', exit_code: null, status: 'in_progress' } });
  say({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: 'a b', exit_code: 0, status: 'completed' } });
  say({ type: 'item.completed', item: { id: 'item_2', type: 'file_change', changes: [{ path: '/work/shop/cart.ts', kind: 'update' }, { path: '/work/shop/new.ts', kind: 'add' }], status: 'completed' } });
  say({ type: 'item.started', item: { id: 'item_3', type: 'mcp_tool_call', server: 'harbor', tool: 'harbor_get_knowledge', arguments: {}, status: 'in_progress' } });
  say({ type: 'item.completed', item: { id: 'item_4', type: 'web_search', query: 'vitest poll' } });
  say({ type: 'item.completed', item: { id: 'item_5', type: 'todo_list', items: [] } });
  say({ type: 'item.completed', item: { id: 'item_6', type: 'agent_message', text: 'Fixed it.' } });
  say({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
} else if (text === 'save') {
  say({ type: 'thread.started', thread_id: 'from-codex' });
  const call = { id: 'item_1', type: 'mcp_tool_call', server: 'harbor', tool: 'harbor_record_learning', arguments: { kind: 'convention', content: 'Use pnpm, never npm.' } };
  say({ type: 'item.started', item: { ...call, status: 'in_progress' } });
  say({ type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: 'Recorded as #lrn_a3f1 (CONVENTION): saved to Harbor (live now, recalled in its Space). No approval needed.' }] } } });
  say({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Saved it.' } });
  say({ type: 'turn.completed', usage: {} });
} else if (text.startsWith('args')) {
  say({ type: 'thread.started', thread_id: 'from-codex' });
  say({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) } });
  say({ type: 'turn.completed', usage: {} });
} else if (text === 'failed') {
  say({ type: 'thread.started', thread_id: 'from-codex' });
  say({ type: 'error', message: 'Reconnecting... 1/5' });
  say({ type: 'turn.failed', error: { message: 'You exceeded your current quota.' } });
} else if (text === 'hang') {
  say({ type: 'thread.started', thread_id: 'from-codex' });
  say({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Working.' } });
  setInterval(() => undefined, 1000);
} else if (text === 'error then exit') {
  say({ type: 'error', message: 'stream disconnected before completion' });
  process.stderr.write('some log line\\n');
  process.exit(1);
} else if (text === 'stderr only') {
  process.stderr.write('Error: thread not found\\n');
  process.exit(1);
} else if (text === 'not a repo') {
  // codex-cli 0.177.4, word for word, outside a git repository.
  process.stderr.write('Reading additional input from stdin...\\nNot inside a trusted directory and --skip-git-repo-check was not specified.\\n');
  process.exit(1);
} else if (text === 'no rollout') {
  process.stderr.write('Error: thread/resume: thread/resume failed: no rollout found for thread id 019a0000-0000-7000-8000-000000000000 (code -32600)\\n');
  process.exit(1);
}
`;

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-thread-runs-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  for (const [name, source] of [
    ['claude', FAKE_CLAUDE],
    ['codex', FAKE_CODEX],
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

/** A send as the page makes it: resume a Claude Code chat in ask mode, unless `more` says otherwise. */
const request = (text: string, more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 's1',
  vendor: 'claude',
  cwd,
  text,
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
});

/** Run one send to its end, and the events it streamed. */
function runToEnd(runs: ThreadRuns, text: string, id = 's1', more: Partial<ThreadSendRequest> = {}): Promise<ThreadRunEvent[]> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request(text, { id, ...more }), (event) => {
      events.push(event);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

/** The argv and folder the fake printed, from its first text event. */
function argsSeen(events: ThreadRunEvent[]): {
  argv: string[];
  cwd: string;
  stdin?: string;
} {
  const first = events.find((event) => event.kind === 'text');
  if (first?.kind !== 'text') throw new Error(`no text in ${JSON.stringify(events)}`);
  return JSON.parse(first.text) as {
    argv: string[];
    cwd: string;
    stdin?: string;
  };
}

describe('a message to Claude Code', () => {
  it('streams the reply text and tools in order, then done', async () => {
    let n = 0;
    const runs = new ThreadRuns({ env: env(), newRunId: () => `run-${++n}` });
    const events = await runToEnd(runs, 'reply');
    expect(events).toEqual([
      { runId: 'run-1', threadId: 's1', kind: 'text', text: 'Looking.' },
      {
        runId: 'run-1',
        threadId: 's1',
        kind: 'tool',
        name: 'Bash',
        detail: 'ls -la src',
      },
      {
        runId: 'run-1',
        threadId: 's1',
        kind: 'tool',
        name: 'Read',
        detail: '/work/shop/cart.ts',
      },
      {
        runId: 'run-1',
        threadId: 's1',
        kind: 'tool',
        name: 'TodoWrite',
        detail: 'TodoWrite',
      },
      { runId: 'run-1', threadId: 's1', kind: 'text', text: 'Fixed it.' },
      { runId: 'run-1', threadId: 's1', kind: 'done', ok: true },
    ]);
    // The result closes its stdin, and the agent exits on its own.
    await expect.poll(() => runs.isRunning('s1')).toBe(false);
  });

  it('says what a Harbor save saved, read off its input, and the id Harbor answered, and no other tool result', async () => {
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-1' });
    const events = await runToEnd(runs, 'save');
    const at = { runId: 'run-1', threadId: 's1' };
    expect(events).toEqual([
      {
        ...at,
        kind: 'tool',
        name: 'mcp__harbor__harbor_record_learning',
        detail: 'mcp__harbor__harbor_record_learning',
        saved: {
          call: 't1',
          text: 'The cart tests need a seeded DB.',
          type: 'GOTCHA',
        },
      },
      { ...at, kind: 'harbor-saved', call: 't1', ref: 'lrn_002d', live: false },
      { ...at, kind: 'tool', name: 'Bash', detail: 'grep lrn_ notes.md' },
      { ...at, kind: 'text', text: 'Saved it.' },
      { ...at, kind: 'done', ok: true },
    ]);
  });

  it('streams the words as they are written, then the whole message in their place, once', async () => {
    const noted: unknown[] = [];
    const usage = {
      note: (...args: unknown[]) => noted.push(args),
    } as unknown as RunUsage;
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-1', usage });
    const events = await runToEnd(runs, 'partial');
    const at = { runId: 'run-1', threadId: 's1' };
    expect(events).toEqual([
      { ...at, kind: 'text-delta', key: 'msg_1:1', text: 'Fix' },
      { ...at, kind: 'text-delta', key: 'msg_1:1', text: 'ing' },
      { ...at, kind: 'text-delta', key: 'msg_1:1', text: ' it.' },
      { ...at, kind: 'text', text: 'Fixing it.', replaces: ['msg_1:1'] },
      { ...at, kind: 'tool', name: 'Bash', detail: 'ls' },
      { ...at, kind: 'text-delta', key: 'msg_2:0', text: 'Do' },
      { ...at, kind: 'text', text: '', replaces: ['msg_2:0'] },
      { ...at, kind: 'text-delta', key: 'msg_3:0', text: 'Done.' },
      { ...at, kind: 'text-delta', key: 'msg_3:1', text: ' Really' },
      { ...at, kind: 'text-delta', key: 'msg_3:1', text: '.' },
      {
        ...at,
        kind: 'text',
        text: 'Done. Really.',
        replaces: ['msg_3:0', 'msg_3:1'],
      },
      { ...at, kind: 'done', ok: true },
    ]);
    // As the page puts them together: each whole message once, nothing left growing.
    const parts: { key?: string; text: string }[] = [];
    for (const event of events) {
      if (event.kind === 'text-delta') {
        const part = parts.find((each) => each.key === event.key);
        if (part) part.text += event.text;
        else parts.push({ key: event.key, text: event.text });
      } else if (event.kind === 'text') {
        const first = parts.findIndex((each) => each.key !== undefined && event.replaces?.includes(each.key));
        const kept = parts.filter((each) => each.key === undefined || !event.replaces?.includes(each.key));
        if (event.text !== '') kept.splice(first < 0 ? kept.length : first, 0, { text: event.text });
        parts.splice(0, parts.length, ...kept);
      }
    }
    expect(parts).toEqual([{ text: 'Fixing it.' }, { text: 'Done. Really.' }]);
    // The stream counts no tokens of its own: Claude Code's chat file keeps them.
    expect(noted).toEqual([]);
  });

  it('reads a partial line as nothing on its own, and still reads the lines around it', () => {
    const read = claudeLineReader();
    expect(
      read(
        JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_stop' },
          session_id: 's1',
          parent_tool_use_id: null,
        })
      )
    ).toEqual([]);
    expect(
      read(
        JSON.stringify({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed' },
        })
      )
    ).toEqual([{ kind: 'rate-limit', info: { status: 'allowed' } }]);
    // A message with no partial lines before it reads as it always did.
    expect(
      read(
        JSON.stringify({
          type: 'assistant',
          message: { id: 'm9', content: [{ type: 'text', text: 'Hi.' }] },
        })
      )
    ).toEqual([{ kind: 'text', text: 'Hi.' }]);
    expect(
      read(
        JSON.stringify({
          type: 'result',
          is_error: false,
          result: 'Hi.',
          user_message_uuids: ['u1'],
        })
      )
    ).toEqual([{ kind: 'done', ok: true, consumed: ['u1'] }]);
  });

  it('resumes the same session in its folder, with the words on stdin, never in the arguments', async () => {
    const runs = new ThreadRuns({ env: env() });
    const seen = argsSeen(await runToEnd(runs, 'args'));
    expect(seen.argv).toEqual([
      '-p',
      '--resume',
      's1',
      '--permission-mode',
      'default',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--chrome',
      '--input-format',
      'stream-json',
    ]);
    // One stream-json user line, named by a uuid the turn's result lists back.
    expect(JSON.parse(seen.stdin ?? '')).toEqual({
      type: 'user',
      message: { role: 'user', content: 'args' },
      parent_tool_use_id: null,
      session_id: 's1',
      uuid: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(seen.argv.some((arg) => /skip-permissions/.test(arg))).toBe(false);
    expect(seen.cwd).toBe(cwd);
  });

  it('runs each mode with its permission mode', async () => {
    const expected: Record<RunMode, string> = {
      ask: 'default',
      edits: 'acceptEdits',
      full: 'bypassPermissions',
      plan: 'plan',
    };
    for (const mode of ['ask', 'edits', 'full', 'plan'] as const) {
      const runs = new ThreadRuns({ env: env() });
      const seen = argsSeen(await runToEnd(runs, 'args', 's1', { mode }));
      expect(seen.argv.slice(3, 5), mode).toEqual(['--permission-mode', expected[mode]]);
    }
  });

  it('turns the left-off brief off for a new chat after "Don\'t carry this", and only then', async () => {
    const said = async (more: Partial<ThreadSendRequest>, id = NEW_ID): Promise<string> => {
      const events = await runToEnd(new ThreadRuns({ env: env() }), 'left-off', id, more);
      const text = events.find((event) => event.kind === 'text');
      return text?.kind === 'text' ? text.text : '';
    };
    expect(await said({ newChat: true, leftOff: false })).toBe('0');
    expect(await said({ newChat: true })).toBe('unset');
    expect(await said({ newChat: true, leftOff: true })).toBe('unset');
    // A chat that already exists has had its first prompt: nothing to turn off.
    expect(await said({ leftOff: false }, 's1')).toBe('unset');
  });

  it('starts a new chat under the page id, and says that id is the session first', async () => {
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-1' });
    const events = await runToEnd(runs, 'args', NEW_ID, {
      newChat: true,
      mode: 'edits',
    });
    expect(events[0]).toEqual({
      runId: 'run-1',
      threadId: NEW_ID,
      kind: 'session',
      sessionId: NEW_ID,
    });
    expect(events.filter((event) => event.kind === 'session')).toHaveLength(1);
    expect(argsSeen(events).argv).toEqual([
      '-p',
      '--session-id',
      NEW_ID,
      '--permission-mode',
      'acceptEdits',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--chrome',
      '--input-format',
      'stream-json',
    ]);
  });

  it('starts a copy of a chat under the page id, with its whole history (--fork-session)', async () => {
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-1' });
    const events = await runToEnd(runs, 'args', NEW_ID, {
      newChat: true,
      mode: 'edits',
      forkOf: 's1',
      leftOff: false,
    });
    expect(events[0]).toEqual({ runId: 'run-1', threadId: NEW_ID, kind: 'session', sessionId: NEW_ID });
    expect(argsSeen(events).argv).toEqual([
      '-p',
      '--resume',
      's1',
      '--fork-session',
      '--session-id',
      NEW_ID,
      '--permission-mode',
      'acceptEdits',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--chrome',
      '--input-format',
      'stream-json',
    ]);
  });

  it('runs on the chosen model', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect(argsSeen(await runToEnd(runs, 'args', 's1', { model: 'opus' })).argv).toEqual([
      '-p',
      '--resume',
      's1',
      '--permission-mode',
      'default',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--chrome',
      '--model',
      'opus',
      '--input-format',
      'stream-json',
    ]);
    const fresh = argsSeen(
      await runToEnd(runs, 'args', NEW_ID, {
        newChat: true,
        model: 'claude-sonnet-5-5[1m]',
      })
    ).argv;
    expect(fresh.slice(-4)).toEqual(['--model', 'claude-sonnet-5-5[1m]', '--input-format', 'stream-json']);
  });

  it('says no session when it carries on a chat', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect((await runToEnd(runs, 'args')).some((event) => event.kind === 'session')).toBe(false);
  });

  it("says the agent's own error from an error result", async () => {
    const runs = new ThreadRuns({ env: env() });
    expect(await runToEnd(runs, 'error result')).toEqual([
      expect.objectContaining({
        kind: 'done',
        ok: false,
        error: 'Credit balance is too low',
      }),
    ]);
  });

  it('says the end of stderr when it stops without a result', async () => {
    const runs = new ThreadRuns({ env: env() });
    const [done] = await runToEnd(runs, 'stderr only');
    expect(done).toMatchObject({ kind: 'done', ok: false });
    const error = done?.kind === 'done' ? (done.error ?? '') : '';
    expect(error.length).toBe(300);
    expect(error.endsWith('Error: No conversation found with session ID: s1')).toBe(true);
  });

  it('says it stopped without a reply when there is nothing to show', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect(await runToEnd(runs, 'silent')).toEqual([
      expect.objectContaining({
        kind: 'done',
        ok: false,
        error: 'Claude Code stopped without a reply.',
      }),
    ]);
  });

  it('sends /compact as the prompt of a resumed print-mode turn, and shows what Claude Code said back', async () => {
    let n = 0;
    const runs = new ThreadRuns({ env: env(), newRunId: () => `run-${++n}` });
    const events = await runToEnd(runs, '/compact keep the API notes');
    expect(events).toEqual([
      {
        runId: 'run-1',
        threadId: 's1',
        kind: 'text',
        text: 'Compacted. 42K tokens freed.',
      },
      { runId: 'run-1', threadId: 's1', kind: 'done', ok: true },
    ]);
    const argv = JSON.parse(readFileSync(join(cwd, 'argv.json'), 'utf8')) as string[];
    // Resumed, never a new session, and the command whole as the words of one stdin line.
    expect(argv.slice(0, 3)).toEqual(['-p', '--resume', 's1']);
    expect(argv).not.toContain('/compact keep the API notes');
    const line = JSON.parse(readFileSync(join(cwd, 'stdin.json'), 'utf8')) as {
      message: { content: unknown };
    };
    expect(line.message.content).toBe('/compact keep the API notes');
  });
});

describe('reading a Claude Code run', () => {
  const line = (value: object): string => JSON.stringify(value);
  const ok = (result: string): string => line({ type: 'result', subtype: 'success', is_error: false, result });

  it("shows a command's result when the model never spoke", () => {
    const read = claudeLineReader();
    expect(read(line({ type: 'system', subtype: 'compact_boundary' }))).toEqual([]);
    expect(read(ok('Not enough messages to compact.'))).toEqual([
      { kind: 'text', text: 'Not enough messages to compact.' },
      { kind: 'done', ok: true },
    ]);
  });

  it('never repeats the reply of a turn the model worked in, and says nothing for an empty result', () => {
    const spoke = claudeLineReader();
    spoke(
      line({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Fixed it.' }] },
      })
    );
    expect(spoke(ok('Fixed it.'))).toEqual([{ kind: 'done', ok: true }]);
    const tools = claudeLineReader();
    tools(
      line({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }],
        },
      })
    );
    expect(tools(ok('Done.'))).toEqual([{ kind: 'done', ok: true }]);
    expect(claudeLineReader()(ok(''))).toEqual([{ kind: 'done', ok: true }]);
  });
});

describe('one run per thread', () => {
  it('turns a second send away while the first is answering, and lets another thread run', async () => {
    const runs = new ThreadRuns({ env: env() });
    const events: ThreadRunEvent[] = [];
    expect(runs.send(request('hang'), (event) => events.push(event)).ok).toBe(true);
    expect(runs.send(request('reply'), () => undefined)).toEqual({
      ok: false,
      error: STILL_ANSWERING,
    });
    const other = runToEnd(runs, 'reply', 's2');
    await expect(other).resolves.toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
    runs.stopAll();
  });

  it('takes the next message when the last answer ended but its agent never exited', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50, exitGraceMs: 100 });
    const first = await runToEnd(runs, 'answer then hang');
    expect(first).toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
    expect(runs.rejoin('s1', () => undefined)).toBeNull();
    // The app waits for a finished agent before each send (main.ts); one that never exits is killed.
    await runs.waitForExit('s1');
    expect(runs.isRunning('s1')).toBe(false);
    const next = await runToEnd(runs, 'reply');
    expect(next).toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
    runs.stopAll();
  });

  it('keeps the answer going while an agent of its own works, and shows the turn Claude Code takes after it', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50 });
    const events = await runToEnd(runs, 'background agent');
    const texts = events.filter((event) => event.kind === 'text').map((event) => (event as { text: string }).text);
    // Before the fix the run ended at the first result and "Found it." never showed.
    expect(texts).toEqual(['Researching in the background.', 'Found it.']);
    expect(events.filter((event) => event.kind === 'done')).toEqual([expect.objectContaining({ kind: 'done', ok: true })]);
    runs.stopAll();
  });

  it('ends the answer when the agent is done and Claude Code takes no further turn', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50, settleMs: 200 });
    const events = await runToEnd(runs, 'background agent quiet');
    expect(events.filter((event) => event.kind === 'done')).toEqual([expect.objectContaining({ kind: 'done', ok: true })]);
    runs.stopAll();
  });

  it("waits out a long think in the turn Claude Code takes after its agent, and shows that turn", async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50, settleMs: 200 });
    const events = await runToEnd(runs, 'background agent thinks');
    const texts = events.filter((event) => event.kind === 'text').map((event) => (event as { text: string }).text);
    expect(texts).toEqual(['Researching in the background.', 'Found it.']);
    expect(events.filter((event) => event.kind === 'done')).toHaveLength(1);
    runs.stopAll();
  });

  it('waits out Claude Code compacting the chat in the turn it takes after its agent', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50, settleMs: 200 });
    const events = await runToEnd(runs, 'background agent compacts');
    const texts = events.filter((event) => event.kind === 'text').map((event) => (event as { text: string }).text);
    // Before the fix the run ended while it compacted, and "Found it." never showed.
    expect(texts).toEqual(['Researching in the background.', 'Found it.']);
    // The page hears it is compacting, so it says so and does not call the quiet stuck.
    expect(events).toContainEqual(expect.objectContaining({ kind: 'compacting' }));
    expect(events.filter((event) => event.kind === 'done')).toHaveLength(1);
    runs.stopAll();
  });

  it('lets an agent whose answer ended run its exit hooks before the next message, and never kills it', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50 });
    await runToEnd(runs, 'slow exit');
    await runs.waitForExit('s1');
    expect(runs.isRunning('s1')).toBe(false);
    expect(readFileSync(join(cwd, 'session-end'), 'utf8')).toBe('yes');
    expect(() => readFileSync(join(cwd, 'sigterm'), 'utf8')).toThrow();
    rmSync(join(cwd, 'session-end'), { force: true });
  });

  it('ends the answer at once when only a background shell (a dev server) still runs', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50 });
    const started = Date.now();
    const events = await runToEnd(runs, 'background shell');
    expect(events).toContainEqual(expect.objectContaining({ kind: 'done', ok: true }));
    expect(Date.now() - started).toBeLessThan(5_000);
    runs.stopAll();
  });

  it('stop says "Stopped." once, kills the agent, and frees the thread', async () => {
    const runs = new ThreadRuns({ env: env() });
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request('hang'), (event) => events.push(event));
    if (!reply.ok) throw new Error(reply.error);
    await expect.poll(() => events.length).toBe(1);
    expect(runs.stop('s1')).toEqual({ ok: true });
    expect(events.at(-1)).toEqual({
      runId: reply.runId,
      threadId: 's1',
      kind: 'done',
      ok: false,
      error: STOPPED,
    });
    expect(runs.stop('s1')).toEqual({ ok: false });
    await expect.poll(() => runs.isRunning('s1')).toBe(false);
    expect(events.filter((event) => event.kind === 'done')).toHaveLength(1);
  });

  it('kills an agent that ignores SIGTERM after the grace time', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 100 });
    const events: ThreadRunEvent[] = [];
    runs.send(request('stubborn'), (event) => events.push(event));
    await expect.poll(() => events.length).toBe(1);
    runs.stop('s1');
    await expect.poll(() => runs.isRunning('s1'), { timeout: 3000 }).toBe(false);
  });

  it('says the agent is alive when it prints, at most once a while, and never on a quick run', async () => {
    const quick = await runToEnd(new ThreadRuns({ env: env() }), 'reply');
    expect(quick.some((event) => event.kind === 'alive')).toBe(false);
    const runs = new ThreadRuns({ env: env(), aliveEveryMs: 0 });
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request('hang'), (event) => events.push(event));
    if (!reply.ok) throw new Error(reply.error);
    await expect.poll(() => events.some((event) => event.kind === 'text')).toBe(true);
    expect(events[0]).toEqual({
      runId: reply.runId,
      threadId: 's1',
      kind: 'alive',
    });
    runs.stopAll();
  });

  it('stops a run that prints nothing for its time', async () => {
    const runs = new ThreadRuns({ env: env(), timeoutMs: 200 });
    const events = await runToEnd(runs, 'hang');
    expect(events.at(-1)).toMatchObject({
      kind: 'done',
      ok: false,
      error: expect.stringMatching(/nothing for 30 minutes/),
    });
  });

  it('never stops a run that keeps printing, however long it works', async () => {
    const runs = new ThreadRuns({ env: env(), timeoutMs: 200 });
    const events = await runToEnd(runs, 'chatty');
    // Before the fix the run was stopped at its time while the agent still worked.
    expect(events.at(-1)).toMatchObject({ kind: 'done', ok: true });
  });

  it('lists the chats with an answer running, and not one whose answer ended', async () => {
    const runs = new ThreadRuns({ env: env() });
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request('hang'), (event) => events.push(event));
    if (!reply.ok) throw new Error(reply.error);
    expect(runs.running()).toEqual([{ threadId: 's1', vendor: 'claude', cwd }]);
    runs.stop('s1');
    expect(runs.running()).toEqual([]);
  });
});

describe('a turn Claude Code takes by itself after its answer ended', () => {
  it('opens the run again under a new id, which a page can rejoin, and ends it once more', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50 });
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request('shell wakes'), (event) => events.push(event));
    if (!reply.ok) throw new Error(reply.error);
    // The answer ends at once: a background shell is not waited on.
    await expect.poll(() => events.some((event) => event.kind === 'done')).toBe(true);
    expect(runs.running()).toEqual([]);

    // The shell finishes and the agent works on: before the fix these words were dropped.
    await expect.poll(() => events.some((event) => event.kind === 'text' && event.text === 'CI is green, merging.')).toBe(true);
    const own = events.find((event) => event.kind === 'text' && event.text === 'CI is green, merging.');
    expect(own?.runId).not.toBe(reply.runId);

    await expect.poll(() => events.filter((event) => event.kind === 'done')).toHaveLength(2);
    const ends = events.filter((event) => event.kind === 'done');
    expect(ends.map((event) => event.runId)).toEqual([reply.runId, own?.runId]);
    expect(ends[1]).toMatchObject({ ok: true });
  });

  it('is what a page that asks gets back: no message of yours, the turn so far', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 50 });
    let rejoined: ReturnType<ThreadRuns['rejoin']> = null;
    const reply = runs.send(request('shell wakes'), (event) => {
      // Asked the moment the turn's first words come, as the page does.
      if (event.kind === 'text' && event.text === 'CI is green, merging.') rejoined = runs.rejoin('s1', () => undefined);
    });
    if (!reply.ok) throw new Error(reply.error);
    await expect.poll(() => rejoined).not.toBeNull();
    expect(rejoined).toMatchObject({ own: true, text: '', vendor: 'claude' });
    expect(rejoined).toHaveProperty('events', [expect.objectContaining({ kind: 'text', text: 'CI is green, merging.' })]);
    runs.stopAll();
  });
});

describe('a page that lost its run (a reload)', () => {
  it('gets the live run back with its events so far, and the events after go to its new sink', async () => {
    const runs = new ThreadRuns({ env: env() });
    const before: ThreadRunEvent[] = [];
    const reply = runs.send(request('wait', { mode: 'edits', model: 'opus', effort: 'high' }), (event) => before.push(event));
    if (!reply.ok) throw new Error(reply.error);
    await expect.poll(() => before.some((event) => event.kind === 'text')).toBe(true);

    const after: ThreadRunEvent[] = [];
    const running = runs.rejoin('s1', (event) => after.push(event));
    expect(running).toEqual({
      runId: reply.runId,
      vendor: 'claude',
      startedAt: expect.any(String),
      text: 'wait',
      mode: 'edits',
      model: 'opus',
      effort: 'high',
      events: [{ runId: reply.runId, threadId: 's1', kind: 'text', text: 'Working.' }],
    });
    expect(Number.isNaN(Date.parse(running?.startedAt ?? ''))).toBe(false);

    // The run goes on: what it says next reaches the page that rejoined, not the old one.
    const count = before.length;
    expect(runs.steer({ threadId: 's1', text: 'Done now.' })).toEqual({ ok: true });
    await expect.poll(() => after.some((event) => event.kind === 'done')).toBe(true);
    expect(after).toEqual([
      { runId: reply.runId, threadId: 's1', kind: 'text', text: 'Done now.' },
      { runId: reply.runId, threadId: 's1', kind: 'done', ok: true },
    ]);
    expect(before).toHaveLength(count);
    await expect.poll(() => runs.isRunning('s1')).toBe(false);
  });

  it('answers null for a chat with nothing running, an ended run, or no id', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect(runs.rejoin('s1', () => undefined)).toBeNull();
    expect(runs.rejoin(42, () => undefined)).toBeNull();
    await runToEnd(runs, 'reply');
    expect(runs.rejoin('s1', () => undefined)).toBeNull();
    const reply = runs.send(request('stubborn', { id: 's2' }), () => undefined);
    if (!reply.ok) throw new Error(reply.error);
    runs.stop('s2');
    // Stopped: the agent may still be exiting, but the answer is over.
    expect(runs.isRunning('s2')).toBe(true);
    expect(runs.rejoin('s2', () => undefined)).toBeNull();
    runs.stopAll();
  });

  it('keeps the finished words in place of the growing ones they replace', async () => {
    const runs = new ThreadRuns({ env: env() });
    const seen: ThreadRunEvent[] = [];
    const reply = runs.send(request('growing'), (event) => seen.push(event));
    if (!reply.ok) throw new Error(reply.error);
    await expect.poll(() => seen.some((event) => event.kind === 'text')).toBe(true);
    expect(seen.some((event) => event.kind === 'text-delta')).toBe(true);
    const running = runs.rejoin('s1', () => undefined);
    expect(running?.events.map((event) => event.kind)).toEqual(['text']);
    expect(running?.events[0]).toMatchObject({ kind: 'text', text: 'Fixing it.' });
    runs.stopAll();
  });
});

describe('what is not sent', () => {
  const runs = (): ThreadRuns => new ThreadRuns({ env: env() });
  const send = (body: unknown): unknown => runs().send(body, () => undefined);

  it('names the agent that cannot be written to yet', () => {
    expect(send(request('hi', { vendor: 'aider' }))).toEqual({
      ok: false,
      error: 'Writing to aider from Harbor is not built yet. Open the chat in aider to carry on.',
    });
  });

  it('checks the mode and whether the chat is new, with a plain sentence', () => {
    const base = request('hi');
    const modeError = 'Harbor could not send this: choose what the agent may do (ask, edits or full).';
    for (const mode of [undefined, '', 'default', 'bypassPermissions', 'ASK', 1]) {
      expect(send({ ...base, mode }), String(mode)).toEqual({
        ok: false,
        error: modeError,
      });
    }
    for (const newChat of [undefined, 'true', 1, null]) {
      expect(send({ ...base, newChat }), String(newChat)).toEqual({
        ok: false,
        error: 'Harbor could not send this: the page did not say whether this is a new chat.',
      });
    }
  });

  it('makes a copy only as a new Claude Code chat of another real chat', () => {
    const copyError = {
      ok: false,
      error: 'Harbor could not send this: only a new Claude Code chat can start as a copy of another.',
    };
    expect(send(request('hi', { forkOf: 's1' }))).toEqual(copyError);
    expect(send(request('hi', { id: NEW_ID, newChat: true, vendor: 'codex', forkOf: 's1' }))).toEqual(copyError);
    expect(send(request('hi', { id: NEW_ID, newChat: true, forkOf: NEW_ID }))).toEqual(copyError);
    for (const forkOf of ['', '../x', '-r', 7]) {
      expect(send({ ...request('hi', { id: NEW_ID, newChat: true }), forkOf }), String(forkOf)).toEqual(copyError);
    }
  });

  it('starts a new chat only under a fresh UUID v4', () => {
    const newChatError = {
      ok: false,
      error: 'Harbor could not send this: a new chat needs a fresh id.',
    };
    for (const id of [
      's1',
      '3f2b8c1e-9a4d-1e7f-8b6a-1c2d3e4f5a6b',
      '3f2b8c1e9a4d4e7f8b6a1c2d3e4f5a6b',
      `${NEW_ID}x`,
      '3f2b8c1e-9a4d-4e7f-cb6a-1c2d3e4f5a6b',
    ]) {
      expect(send(request('hi', { id, newChat: true })), id).toEqual(newChatError);
      expect(send(request('hi', { id, newChat: true, vendor: 'codex' })), id).toEqual(newChatError);
    }
  });

  it('passes on only a model name it can give as one word, and no model means the default', async () => {
    const modelError = {
      ok: false,
      error: 'Harbor could not send this: that model name is not one Harbor can pass on.',
    };
    for (const model of ['', ' ', '--dangerously-skip-permissions', '-m', 'gpt 5', 'a;b', 'x'.repeat(101), 'opus\n', 5, {}, true]) {
      expect(send(request('hi', { model: model as string })), JSON.stringify(model)).toEqual(modelError);
    }
    for (const model of ['opus', 'gpt-6.2-sol', 'anthropic/claude-sonnet-5', 'sonnet[1m]', 'us.anthropic.claude:0', 'x'.repeat(100)]) {
      expect(checkSendRequest(request('hi', { model }))).toMatchObject({
        model,
      });
    }
    expect(checkSendRequest(request('hi'))).toMatchObject({ model: null });
    const { model: _dropped, ...older } = request('hi');
    expect(checkSendRequest(older)).toMatchObject({ model: null });
  });

  it('checks the id, the words and the folder', () => {
    const base = request('hi');
    for (const bad of [
      null,
      'hi',
      { ...base, id: '--dangerously-skip-permissions' },
      { ...base, id: '../x' },
      { ...base, id: 5 },
      { ...base, text: '' },
      { ...base, text: '   ' },
      { ...base, text: 7 },
      { ...base, text: 'x'.repeat(20_001) },
      { ...base, cwd: 'shop' },
      { ...base, cwd: join(cwd, 'gone') },
      { ...base, cwd: join(bin, 'claude') },
      { ...base, vendor: '' },
    ]) {
      const reply = send(bad) as { ok: boolean; error?: string };
      expect(reply.ok, JSON.stringify(bad)?.slice(0, 80)).toBe(false);
      expect(reply.error).toMatch(/^[A-Z].*\.$/);
    }
  });

  it('says Claude Code is missing when it is not on the PATH, and never looks in a relative folder', () => {
    const missing = new ThreadRuns({ env: { PATH: `.:relative:${cwd}` } });
    expect(missing.send(request('hi'), () => undefined)).toEqual({
      ok: false,
      error: CLAUDE_MISSING,
    });
    expect(claudeOnPath({ PATH: `bin:${bin}` })).toBe(join(bin, 'claude'));
    expect(claudeOnPath({ PATH: '' })).toBeNull();
  });

  it('says Codex is missing when it is not on the PATH, and never looks in a relative folder', () => {
    const missing = new ThreadRuns({ env: { PATH: `.:relative:${cwd}` } });
    expect(missing.send(request('hi', { vendor: 'codex' }), () => undefined)).toEqual({ ok: false, error: CODEX_MISSING });
    expect(CODEX_MISSING).toBe('Codex is not installed on this Mac, or not on the PATH Harbor runs with.');
    expect(codexOnPath({ PATH: `relative:${bin}` })).toBe(join(bin, 'codex'));
    expect(codexOnPath({ PATH: '' })).toBeNull();
  });
});

describe('a message to Codex', () => {
  const codex = (more: Partial<ThreadSendRequest> = {}): Partial<ThreadSendRequest> => ({ vendor: 'codex', ...more });

  it('maps its JSON lines to the same events: session, tools once each, the message, then done', async () => {
    let n = 0;
    const runs = new ThreadRuns({ env: env(), newRunId: () => `run-${++n}` });
    const events = await runToEnd(runs, 'reply', NEW_ID, codex({ newChat: true }));
    const at = { runId: 'run-1', threadId: NEW_ID };
    expect(events).toEqual([
      {
        ...at,
        kind: 'session',
        sessionId: '0199a213-81c0-7800-8aa1-bbab2a035a53',
      },
      { ...at, kind: 'tool', name: 'Shell', detail: 'bash -lc ls' },
      {
        ...at,
        kind: 'tool',
        name: 'Edit',
        detail: '/work/shop/cart.ts, /work/shop/new.ts',
      },
      {
        ...at,
        kind: 'tool',
        name: 'harbor_get_knowledge',
        detail: 'harbor harbor_get_knowledge',
      },
      { ...at, kind: 'tool', name: 'WebSearch', detail: 'vitest poll' },
      { ...at, kind: 'text', text: 'Fixed it.' },
      { ...at, kind: 'done', ok: true },
    ]);
    await expect.poll(() => runs.isRunning(NEW_ID)).toBe(false);
  });

  it('says what a Harbor save saved and the id Harbor answered, from the call and its end', async () => {
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-1' });
    const events = await runToEnd(runs, 'save', 'from-codex', codex());
    const at = { runId: 'run-1', threadId: 'from-codex' };
    expect(events.filter((event) => event.kind === 'tool' || event.kind === 'harbor-saved')).toEqual([
      {
        ...at,
        kind: 'tool',
        name: 'harbor_record_learning',
        detail: 'harbor harbor_record_learning',
        saved: {
          call: 'item_1',
          text: 'Use pnpm, never npm.',
          type: 'CONVENTION',
        },
      },
      {
        ...at,
        kind: 'harbor-saved',
        call: 'item_1',
        ref: 'lrn_a3f1',
        live: true,
      },
    ]);
  });

  it('resumes the chat in its folder with the exact words for each mode', async () => {
    const expected: Record<RunMode, string[]> = {
      ask: ['-c', 'sandbox_mode="read-only"'],
      edits: ['-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=false'],
      full: ['--dangerously-bypass-approvals-and-sandbox'],
      plan: ['-c', 'sandbox_mode="read-only"'],
    };
    for (const mode of ['ask', 'edits', 'full', 'plan'] as const) {
      const runs = new ThreadRuns({ env: env() });
      const events = await runToEnd(runs, 'args', 'codex-thread-1', codex({ mode }));
      expect(
        events.some((event) => event.kind === 'session'),
        mode
      ).toBe(false);
      const seen = argsSeen(events);
      // Codex has no headless plan mode: read-only, and the message asks for a plan.
      const words = mode === 'plan' ? `args\n\n${PLAN_NOTE}` : 'args';
      expect(seen.argv, mode).toEqual(['exec', 'resume', '--json', ...expected[mode], 'codex-thread-1', '--', words]);
      expect(seen.cwd).toBe(cwd);
    }
  });

  it('starts a new chat in the folder with the exact words, and says the id Codex gave it', async () => {
    const runs = new ThreadRuns({ env: env() });
    const events = await runToEnd(runs, 'args', NEW_ID, codex({ newChat: true, mode: 'edits' }));
    expect(events[0]).toMatchObject({
      threadId: NEW_ID,
      kind: 'session',
      sessionId: 'from-codex',
    });
    const seen = argsSeen(events);
    expect(seen.argv).toEqual([
      'exec',
      '--json',
      '-C',
      cwd,
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'sandbox_workspace_write.network_access=false',
      '--',
      'args',
    ]);
    expect(seen.argv).not.toContain(NEW_ID);
    expect(seen.cwd).toBe(cwd);
  });

  it('runs on the chosen model with -m, before the id and the words', async () => {
    const runs = new ThreadRuns({ env: env() });
    const resumed = argsSeen(await runToEnd(runs, 'args', 'codex-thread-1', codex({ model: 'gpt-6.2-sol' }))).argv;
    expect(resumed).toEqual([
      'exec',
      'resume',
      '--json',
      '-c',
      'sandbox_mode="read-only"',
      '-m',
      'gpt-6.2-sol',
      'codex-thread-1',
      '--',
      'args',
    ]);
    const fresh = argsSeen(await runToEnd(runs, 'args', NEW_ID, codex({ newChat: true, mode: 'full', model: 'gpt-6.2-sol' }))).argv;
    expect(fresh).toEqual(['exec', '--json', '-C', cwd, '--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-6.2-sol', '--', 'args']);
  });

  it("says the failed turn's own message", async () => {
    const runs = new ThreadRuns({ env: env() });
    expect((await runToEnd(runs, 'failed', 'codex-thread-1', codex())).at(-1)).toMatchObject({
      kind: 'done',
      ok: false,
      error: 'You exceeded your current quota.',
    });
  });

  it('says the last error when it exits without ending the turn, else the end of stderr', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect((await runToEnd(runs, 'error then exit', 'codex-thread-1', codex())).at(-1)).toMatchObject({
      kind: 'done',
      ok: false,
      error: 'stream disconnected before completion',
    });
    expect((await runToEnd(runs, 'stderr only', 'codex-thread-1', codex())).at(-1)).toMatchObject({
      kind: 'done',
      ok: false,
      error: 'Error: thread not found',
    });
  });

  it('says in plain words when Codex refuses a folder that is not a git repository, or lost the chat', async () => {
    const runs = new ThreadRuns({ env: env() });
    expect((await runToEnd(runs, 'not a repo', 'codex-thread-1', codex())).at(-1)).toMatchObject({
      kind: 'done',
      ok: false,
      error:
        'Codex only works in a git repository or a folder you trusted in Codex. Run `git init` in the folder or open it in Codex once, then send again.',
    });
    expect((await runToEnd(runs, 'no rollout', 'codex-thread-1', codex())).at(-1)).toMatchObject({
      kind: 'done',
      ok: false,
      error: 'Codex no longer has this chat on this Mac (its history was removed), so it cannot carry on here. Start a new chat.',
    });
  });

  it('turns a second send away in a running Codex chat, naming Codex', async () => {
    const runs = new ThreadRuns({ env: env() });
    const pending = runToEnd(runs, 'reply', 'codex-thread-1', codex());
    expect(runs.send(request('again', codex({ id: 'codex-thread-1' })), () => undefined)).toEqual({
      ok: false,
      error: 'Codex is still answering in this chat.',
    });
    await pending;
  });

  it("knows a new Codex chat's first answer by the id Codex gave it: no second agent in it, and a page there sees the answer", async () => {
    const runs = new ThreadRuns({ env: env() });
    const draft: ThreadRunEvent[] = [];
    const reply = runs.send(request('hang', codex({ id: NEW_ID, newChat: true })), (event) => draft.push(event));
    if (!reply.ok) throw new Error(reply.error);
    await expect.poll(() => draft.some((event) => event.kind === 'text')).toBe(true);
    // The chat shows in the list under Codex's id while it answers: a send there
    // must not start a second Codex in the same chat.
    expect(runs.isRunning('from-codex')).toBe(true);
    expect(runs.send(request('again', codex({ id: 'from-codex' })), () => undefined)).toEqual({
      ok: false,
      error: 'Codex is still answering in this chat.',
    });
    // The page open on that chat gets the answer, under the id it knows.
    const there: ThreadRunEvent[] = [];
    const running = runs.rejoin('from-codex', (event) => there.push(event));
    expect(running?.runId).toBe(reply.runId);
    expect(running?.events.map((event) => event.threadId)).toEqual(['from-codex', 'from-codex']);
    runs.stop('from-codex');
    expect(there.at(-1)).toMatchObject({ threadId: 'from-codex', kind: 'done', error: STOPPED });
    // The New chat page that sent it hears the end too.
    expect(draft.at(-1)).toMatchObject({ threadId: NEW_ID, kind: 'done', error: STOPPED });
    await expect.poll(() => runs.isRunning('from-codex')).toBe(false);
  });
});

describe('reading Codex lines', () => {
  it('says a failed turn with no words, and ignores what is not an event', () => {
    const state = newCodexLineState();
    expect(readCodexLine('not json', state)).toEqual([]);
    expect(readCodexLine('[1]', state)).toEqual([]);
    expect(readCodexLine(JSON.stringify({ type: 'turn.failed' }), state)).toEqual([
      { kind: 'done', ok: false, error: 'Codex stopped: the turn failed.' },
    ]);
    expect(readCodexLine(JSON.stringify({ type: 'error', message: 'Bad key' }), state)).toEqual([]);
    expect(readCodexLine(JSON.stringify({ type: 'turn.failed', error: {} }), state)).toEqual([
      { kind: 'done', ok: false, error: 'Bad key' },
    ]);
  });

  it('keeps a command to one short line', () => {
    const [event] = readCodexLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'i',
          type: 'command_execution',
          command: `echo ${'a'.repeat(300)}`,
        },
      }),
      newCodexLineState()
    );
    expect(event?.kind === 'tool' ? event.detail : '').toHaveLength(200);
  });
});

describe('reading the stream', () => {
  it('keeps a tool line to one short line', () => {
    expect(toolDetail('Bash', { command: `echo ${'a'.repeat(300)}` })).toHaveLength(200);
    expect(toolDetail('Grep', { pattern: 'TODO' })).toBe('TODO');
    expect(toolDetail('WebFetch', { url: 'https://example.com' })).toBe('https://example.com');
    expect(toolDetail('Task', null)).toBe('Task');
  });

  it('says why an error result with no words failed', () => {
    expect(
      readStreamLine(
        JSON.stringify({
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
        })
      )
    ).toEqual([
      {
        kind: 'done',
        ok: false,
        error: 'Claude Code stopped: error_max_turns.',
      },
    ]);
    expect(readStreamLine('[1,2]')).toEqual([]);
  });
});

describe('the channels', () => {
  it('are named as the page expects, and main answers send and stop but only sends events', () => {
    expect(CHANNELS.threadSend).toBe('harbor:thread-send');
    expect(CHANNELS.threadStop).toBe('harbor:thread-stop');
    expect(CHANNELS.threadRunning).toBe('harbor:thread-running');
    expect(CHANNELS.threadEvent).toBe('harbor:thread-event');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['threadSend', 'threadStop', 'threadRunning']));
    expect(mainCapabilities()).not.toContain('threadEvent');
  });
});
