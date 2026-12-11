// Transcript records (`hooks/_transcript.mjs`): Copilot's and Gemini's records rewritten into
// Claude Code's shape, what the person typed, and the substance gate that joins the
// transcript with the repo's own git status.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CONVERSATION_PROMPTS,
  copilotRecordAsClaude,
  geminiRecordAsClaude,
  parseTranscriptLine,
  personPrompt,
  repoFileChangedSince,
  sessionDidRepoWork,
  sessionHeldConversation,
} from '../hooks/_transcript.mjs';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-transcript-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(records: unknown[], name = 't.jsonl'): string {
  const path = join(dir, name);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'));
  return path;
}

describe('copilotRecordAsClaude', () => {
  it("turns the person's message into a user record, keeping time and the subagent flag", () => {
    expect(copilotRecordAsClaude({ type: 'user.message', timestamp: 't1', agentId: 'sub', data: { content: 'hi' } })).toEqual({
      timestamp: 't1',
      isSidechain: true,
      type: 'user',
      message: { role: 'user', content: 'hi' },
    });
    expect(copilotRecordAsClaude({ type: 'user.message', data: { content: 3 } })).toBeNull();
  });

  it("turns an answer's text and tool requests into Claude blocks, MCP and string arguments included", () => {
    const out = copilotRecordAsClaude({
      type: 'assistant.message',
      data: {
        content: 'Working on it',
        toolRequests: [
          { toolCallId: 'c1', name: 'bash', arguments: { command: 'ls' } },
          { toolCallId: 'c2', name: 'read_file', arguments: '{"filePath":"/r/a.ts"}' },
          { toolCallId: 'c3', mcpServerName: 'harbor', mcpToolName: 'harbor_get_knowledge', arguments: '[1]' },
          { toolCallId: 'c4', name: 'custom', arguments: 'not json' },
          { toolCallId: '', name: 'bash' },
        ],
      },
    });
    expect(out).toEqual({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Working on it' },
          { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'c2', name: 'Read', input: { filePath: '/r/a.ts', file_path: '/r/a.ts' } },
          { type: 'tool_use', id: 'c3', name: 'mcp__harbor__harbor_get_knowledge', input: '[1]' },
          { type: 'tool_use', id: 'c4', name: 'custom', input: 'not json' },
        ],
      },
    });
    expect(copilotRecordAsClaude({ type: 'assistant.message', data: { content: '' } })).toBeNull();
    expect(copilotRecordAsClaude({ type: 'assistant.message', data: { toolRequests: [{ toolCallId: 'x' }] } })).toMatchObject({
      message: { content: [{ type: 'tool_use', id: 'x', name: '', input: {} }] },
    });
  });

  it('turns a finished tool into a tool_result, flagging failures', () => {
    expect(copilotRecordAsClaude({ type: 'tool.execution_complete', data: { toolCallId: 'c1', success: true, result: { content: 'ok' } } })).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
    });
    expect(
      copilotRecordAsClaude({ type: 'tool.execution_complete', data: { toolCallId: 'c1', success: false, error: { message: 'boom' } } }),
    ).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'boom', is_error: true }] },
    });
    expect(copilotRecordAsClaude({ type: 'tool.execution_complete', data: {} })).toBeNull();
  });

  it("keeps a hook's injected context, except the subagent start block", () => {
    expect(copilotRecordAsClaude({ type: 'hook.end', data: { output: { additionalContext: 'rules' } } })).toEqual({
      type: 'attachment',
      attachment: { type: 'hook_additional_context', content: ['rules'] },
    });
    expect(copilotRecordAsClaude({ type: 'hook.end', data: { hookType: 'subagentStart', output: { additionalContext: 'x' } } })).toBeNull();
    expect(copilotRecordAsClaude({ type: 'hook.end', data: { output: {} } })).toBeNull();
  });

  it("frames the person's own ! line as Claude Code does", () => {
    expect(copilotRecordAsClaude({ type: 'tool.user_requested', data: { toolName: 'local_shell', arguments: { command: 'ls' } } })).toEqual({
      type: 'user',
      message: { role: 'user', content: '<bash-input>ls</bash-input>' },
    });
    expect(copilotRecordAsClaude({ type: 'tool.user_requested', data: { toolName: 'other', arguments: { command: 'ls' } } })).toBeNull();
    expect(copilotRecordAsClaude({ type: 'tool.user_requested', data: { toolName: 'local_shell', arguments: '{}' } })).toBeNull();
  });

  it('answers null for anything that is not a Copilot record, or one no reader asks about', () => {
    expect(copilotRecordAsClaude({ type: 'session.start', data: {} })).toBeNull();
    expect(copilotRecordAsClaude({ type: 'user', message: {} })).toBeNull();
    expect(copilotRecordAsClaude({ type: 'a.b', data: [] })).toBeNull();
    expect(copilotRecordAsClaude(null)).toBeNull();
  });
});

describe('geminiRecordAsClaude', () => {
  it('turns user text, string or parts, into a user record', () => {
    expect(geminiRecordAsClaude({ id: '1', type: 'user', timestamp: 't', content: [{ text: 'a' }, 'b', { other: 1 }] })).toEqual({
      timestamp: 't',
      type: 'user',
      message: { role: 'user', content: 'a\nb' },
    });
    expect(geminiRecordAsClaude({ id: '1', type: 'user', content: '' })).toBeNull();
    expect(geminiRecordAsClaude({ id: '1', type: 'user', content: 5 })).toBeNull();
  });

  it("turns an answer's tool calls into tool_use blocks and finished ones into results", () => {
    const out = geminiRecordAsClaude({
      id: '2',
      type: 'gemini',
      content: 'done',
      toolCalls: [
        { id: 'a', name: 'read_file', args: { absolute_path: '/r/a.ts' }, status: 'success', result: [{ functionResponse: { response: { output: 'text' } } }] },
        { id: 'b', name: 'mcp_x', args: null, status: 'error', result: [{ functionResponse: { response: { error: { message: 'bad' } } } }, null] },
        { id: 'c', name: 'run_shell_command', args: { command: 'ls' }, status: 'executing' },
        { id: 'd', name: 'web', status: 'success', result: [{ functionResponse: { response: { error: 'nope' } } }] },
        { name: 'no id' },
      ],
    });
    expect(out).toEqual({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'done' },
          { type: 'tool_use', id: 'a', name: 'Read', input: { absolute_path: '/r/a.ts', file_path: '/r/a.ts' } },
          { type: 'tool_result', tool_use_id: 'a', content: 'text' },
          { type: 'tool_use', id: 'b', name: 'mcp_x', input: {} },
          { type: 'tool_result', tool_use_id: 'b', content: 'bad', is_error: true },
          { type: 'tool_use', id: 'c', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'd', name: 'web', input: {} },
          { type: 'tool_result', tool_use_id: 'd', content: 'nope', is_error: true },
        ],
      },
    });
  });

  it('answers null for info lines, empty answers and non-Gemini records', () => {
    expect(geminiRecordAsClaude({ id: '1', type: 'info', content: 'x' })).toBeNull();
    expect(geminiRecordAsClaude({ id: '1', type: 'gemini', content: '' })).toBeNull();
    expect(geminiRecordAsClaude({ id: '1', type: 'user', uuid: 'u', content: 'x' })).toBeNull();
    expect(geminiRecordAsClaude(null)).toBeNull();
  });
});

describe('parseTranscriptLine', () => {
  it('passes a Claude record through, translates the others, and throws on non-JSON', () => {
    expect(parseTranscriptLine('{"type":"user","message":{"role":"user","content":"x"}}')).toEqual({
      type: 'user',
      message: { role: 'user', content: 'x' },
    });
    expect(parseTranscriptLine('{"type":"user.message","data":{"content":"x"}}')).toMatchObject({ type: 'user' });
    expect(parseTranscriptLine('{"id":"1","type":"user","content":"x"}')).toMatchObject({ type: 'user' });
    expect(() => parseTranscriptLine('{oops')).toThrow();
  });
});

describe('personPrompt', () => {
  const user = (content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'user',
    message: { role: 'user', content },
    ...extra,
  });

  it("returns what the person typed, Cursor's query unwrapped", () => {
    expect(personPrompt(user('  fix   the build  '))).toBe('fix the build');
    expect(personPrompt(user([{ type: 'text', text: '<timestamp>x</timestamp><user_query> do it </user_query>' }]))).toBe('do it');
  });

  it('skips the host, meta, sidechain, compaction summaries, tool results and slash commands', () => {
    expect(personPrompt(user('x', { isMeta: true }))).toBeNull();
    expect(personPrompt(user('x', { isSidechain: true }))).toBeNull();
    expect(personPrompt(user('x', { isCompactSummary: true }))).toBeNull();
    expect(personPrompt(user('x', { promptSource: 'system' }))).toBeNull();
    expect(personPrompt(user('x', { origin: { kind: 'task' } }))).toBeNull();
    expect(personPrompt(user('x', { origin: { kind: 'human' } }))).toBe('x');
    expect(personPrompt(user([{ type: 'tool_result', content: 'x' }]))).toBeNull();
    expect(personPrompt(user('<command-name>/x</command-name>'))).toBeNull();
    expect(personPrompt(user('/compact'))).toBeNull();
    expect(personPrompt(user(''))).toBeNull();
    expect(personPrompt({ type: 'assistant', message: { role: 'assistant', content: 'x' } })).toBeNull();
    expect(personPrompt(null)).toBeNull();
  });
});

describe('sessionHeldConversation', () => {
  const said = (text: string, timestamp = '2026-12-01T00:00:00Z'): Record<string, unknown> => ({
    timestamp,
    type: 'user',
    message: { role: 'user', content: text },
  });

  it(`is true at ${CONVERSATION_PROMPTS} distinct messages, a back-to-back repeat counting once`, () => {
    expect(sessionHeldConversation(transcript(['a', 'b', 'c', 'd', 'e'].map((t) => said(t))))).toBe(true);
    expect(sessionHeldConversation(transcript(['a', 'b', 'b', 'c', 'd'].map((t) => said(t))))).toBe(false);
  });

  it('counts only the messages inside the window', () => {
    const path = transcript([...['a', 'b', 'c'].map((t) => said(t, '2026-11-01T00:00:00Z')), ...['d', 'e'].map((t) => said(t))]);
    expect(sessionHeldConversation(path, Date.parse('2026-11-15T00:00:00Z'))).toBe(false);
    expect(sessionHeldConversation(path)).toBe(true);
  });
});

describe('repo work on disk', () => {
  let repo: string;

  beforeEach(() => {
    repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    };
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'one');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
  });

  const past = (path: string): void => {
    const then = new Date('2020-01-01T00:00:00Z');
    utimesSync(path, then, then);
  };

  it('repoFileChangedSince sees a dirty file changed in the window, and not an old one or a build output', () => {
    const since = Date.now() - 60_000;
    expect(repoFileChangedSince(repo, since)).toBe(false);
    mkdirSync(join(repo, 'dist'));
    writeFileSync(join(repo, 'dist', 'out.js'), 'x');
    expect(repoFileChangedSince(repo, since)).toBe(false);
    writeFileSync(join(repo, 'a.ts'), 'two');
    past(join(repo, 'a.ts'));
    expect(repoFileChangedSince(repo, since)).toBe(false);
    writeFileSync(join(repo, 'new file.ts'), 'x');
    expect(repoFileChangedSince(repo, since)).toBe(true);
  });

  it('repoFileChangedSince reads the new name of a rename', () => {
    execFileSync('git', ['-C', repo, 'mv', 'a.ts', 'b.ts']);
    expect(repoFileChangedSince(repo, 0)).toBe(true);
  });

  it('repoFileChangedSince is false for bad arguments or a folder that is not a repo', () => {
    expect(repoFileChangedSince('', 0)).toBe(false);
    expect(repoFileChangedSince(repo, Number.NaN)).toBe(false);
    expect(repoFileChangedSince(join(dir, 'missing'), 0)).toBe(false);
  });

  it('sessionDidRepoWork: an edit in the repo is enough', () => {
    const path = transcript([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(repo, 'a.ts') } }] } }]);
    expect(sessionDidRepoWork(path, repo, repo)).toBe(true);
  });

  it('sessionDidRepoWork: a writing command needs a repo file changed since the transcript began', () => {
    const shell = { timestamp: new Date().toISOString(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo x > a.ts' } }] } };
    const path = transcript([shell]);
    expect(sessionDidRepoWork(path, repo, repo)).toBe(false);
    writeFileSync(join(repo, 'a.ts'), 'changed');
    expect(sessionDidRepoWork(path, repo, repo)).toBe(true);
    expect(sessionDidRepoWork(path, repo, repo, 0)).toBe(true);
    // A window counts only dated records: an undated command cannot be placed in it.
    const { timestamp: _dropped, ...undated } = shell;
    expect(sessionDidRepoWork(transcript([undated], 'u.jsonl'), repo, repo, 0)).toBe(false);
    const readOnly = transcript([{ timestamp: new Date().toISOString(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }], 'r.jsonl');
    expect(sessionDidRepoWork(readOnly, repo, repo, 0)).toBe(false);
  });
});
