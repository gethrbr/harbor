// Gemini CLI's chats in the history reader: what `harbor guardrail test` replays and what
// the scan counts (skill uses, commands for the broken-rule check). A chat is replayed the
// way Gemini loads it, so a message rewound away is not counted. Scratch folders only.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { commandHistory } from '../knowledge/history.js';
import { geminiCall, geminiChat, readHistory, transcriptFiles, type PastCall, type TranscriptRoots } from '../transcripts.js';

const SINCE = Date.parse('2026-12-01T00:00:00.000Z');
let base: string;
let tmp: string;
let repo: string;
let roots: TranscriptRoots;

function chat(slug: string, name: string, records: unknown[]): string {
  const path = join(tmp, slug, 'chats', name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return path;
}

const META = { sessionId: 's-1', projectHash: 'abc', startTime: '2026-12-08T10:00:00.000Z', kind: 'main' };

function model(id: string, calls: Array<{ id: string; name: string; args: Record<string, unknown> }>, at = '2026-12-08T10:00:05.000Z'): Record<string, unknown> {
  return { id, timestamp: at, type: 'gemini', content: '', toolCalls: calls };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-gemini-history-')));
  tmp = join(base, '.gemini', 'tmp');
  repo = join(base, 'code', 'widgets');
  mkdirSync(repo, { recursive: true });
  const empty = join(base, 'none');
  roots = { claude: empty, codex: empty, cursor: empty, gemini: tmp };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('a Gemini chat, replayed', () => {
  it('keeps the newest copy of a message in the place of the first, and merges $set into the metadata', async () => {
    const path = chat('widgets', 'session-a.jsonl', [
      META,
      { id: 'u1', type: 'user', content: 'go' },
      model('g1', []),
      { id: 'u2', type: 'user', content: 'again' },
      model('g1', [{ id: 't1', name: 'run_shell_command', args: { command: 'ls' } }]),
      { $set: { directories: [repo] } },
    ]);
    const { metadata, messages } = await geminiChat(path);
    expect(messages.map((message) => message['id'])).toEqual(['u1', 'g1', 'u2']);
    expect((messages[1]!['toolCalls'] as unknown[]).length).toBe(1);
    expect(metadata['sessionId']).toBe('s-1');
    expect(metadata['directories']).toEqual([repo]);
  });

  it('drops a rewound message and every one after it, and all of them for an unknown id', async () => {
    const known = chat('widgets', 'session-b.jsonl', [META, { id: 'u1', type: 'user' }, model('g1', []), { id: 'u2', type: 'user' }, { $rewindTo: 'g1' }, model('g2', [])]);
    expect((await geminiChat(known)).messages.map((m) => m['id'])).toEqual(['u1', 'g2']);
    const unknown = chat('widgets', 'session-c.jsonl', [META, { id: 'u1', type: 'user' }, { $rewindTo: 'gone' }, { id: 'u3', type: 'user' }]);
    expect((await geminiChat(unknown)).messages.map((m) => m['id'])).toEqual(['u3']);
  });

  it('merges a $patch into the message it names, and skips lines that are not JSON', async () => {
    const path = join(tmp, 'w', 'chats', 'session-d.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(META)}\nnot json\n${JSON.stringify(model('g1', []))}\n${JSON.stringify({ $patch: { id: 'g1', content: 'done' } })}\n`);
    const { messages } = await geminiChat(path);
    expect(messages).toHaveLength(1);
    expect(messages[0]!['content']).toBe('done');
  });
});

describe("Gemini's calls, in Claude Code's terms", () => {
  const at = { cwd: '/w', session: 's' };
  it('reads a shell command in the folder it ran in', () => {
    expect(geminiCall('run_shell_command', { command: 'git push --force', dir_path: 'api' }, at)).toMatchObject({
      kind: 'command',
      command: 'git push --force',
      cwd: join('/w', 'api'),
      vendor: 'gemini',
    });
  });
  it('reads write_file and replace as Write and Edit, with full paths', () => {
    expect(geminiCall('write_file', { file_path: 'a.ts' }, at)).toMatchObject({ kind: 'file', tool: 'Write', path: join('/w', 'a.ts') });
    expect(geminiCall('replace', { file_path: '/abs/b.ts' }, at)).toMatchObject({ kind: 'file', tool: 'Edit', path: '/abs/b.ts' });
  });
  it('names an MCP tool mcp__<server>__<tool>, and passes over reads', () => {
    expect(geminiCall('mcp_github_merge_pull_request', {}, at)).toMatchObject({ kind: 'mcp', tool: 'mcp__github__merge_pull_request' });
    expect(geminiCall('read_file', { file_path: 'a' }, at)).toBeNull();
  });
});

describe('the history reader, with Gemini', () => {
  beforeEach(() => {
    mkdirSync(join(base, '.gemini'), { recursive: true });
    writeFileSync(join(base, '.gemini', 'projects.json'), JSON.stringify({ projects: { [repo]: 'widgets' } }));
    chat('widgets', 'session-2026-12-08T10-00-aaaa.jsonl', [
      META,
      { id: 'u1', type: 'user', content: 'ship it' },
      model('g1', [
        { id: 'c1', name: 'run_shell_command', args: { command: 'git push --force' } },
        { id: 'c2', name: 'mcp_github_merge_pull_request', args: { pull_number: 7 } },
        { id: 'c3', name: 'activate_skill', args: { name: 'deploy' } },
      ]),
      model('g0', [{ id: 'old', name: 'run_shell_command', args: { command: 'rm -rf build' } }], '2026-11-01T10:00:00.000Z'),
    ]);
    // A subagent's chat, one folder deeper, with a call the main chat does not hold.
    chat('widgets', join('s-1', 'sub.jsonl'), [
      { ...META, sessionId: 'sub-1', kind: 'subagent' },
      model('g9', [{ id: 'c9', name: 'write_file', args: { file_path: 'notes.md' } }]),
    ]);
  });

  it('finds the main and the subagent chats, with the project folder projects.json names', async () => {
    const files = await transcriptFiles(roots, SINCE);
    expect(files.filter((file) => file.vendor === 'gemini')).toHaveLength(2);
    expect(files.every((file) => file.root === repo)).toBe(true);
  });

  it('prefers the folder .project_root names', async () => {
    const other = join(base, 'code', 'moved');
    writeFileSync(join(tmp, 'widgets', '.project_root'), `${other}\n`);
    const files = await transcriptFiles(roots, SINCE);
    expect(files[0]?.root).toBe(other);
  });

  it('hands readHistory every call in the window, counted as Gemini chat files', async () => {
    const calls: PastCall[] = [];
    const read = await readHistory(SINCE, (call) => calls.push(call), roots);
    expect(read.files.gemini).toBe(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'command', command: 'git push --force', cwd: repo, vendor: 'gemini', session: 's-1' }),
        expect.objectContaining({ kind: 'mcp', tool: 'mcp__github__merge_pull_request' }),
        expect.objectContaining({ kind: 'file', tool: 'Write', path: join(repo, 'notes.md'), session: 'sub-1' }),
      ])
    );
    expect(calls.some((call) => call.kind === 'command' && call.command === 'rm -rf build')).toBe(false);
  });

  it("gives the scan Gemini's commands and skill uses, by the folder the chat worked in", async () => {
    const history = await commandHistory(roots, SINCE, { cachePath: null });
    expect(history.runs.some((run) => run.vendor === 'gemini' && run.cwd === repo)).toBe(true);
    expect(history.skillUses).toEqual([{ name: 'deploy', cwd: repo }]);
  });

  it('reads nothing of Gemini when the roots leave it out', async () => {
    const calls: PastCall[] = [];
    const { gemini: _gemini, ...withoutGemini } = roots;
    const read = await readHistory(SINCE, (call) => calls.push(call), withoutGemini);
    expect(read.files.gemini).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
