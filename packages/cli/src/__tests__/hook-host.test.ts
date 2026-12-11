// The host layer every hook reads its payload through (`hooks/_host.mjs`): which agent sent
// the event, and that agent's payload rewritten into Claude Code's shape. Imported in
// process so each branch is checked against the answer the hooks act on.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COPILOT_HOST_ENV,
  DEVIN_HOOK_ENV,
  adoptGeminiInput,
  adoptHookInput,
  asGeminiOutput,
  canonicalEvent,
  canonicalTool,
  copilotDir,
  copilotToolInputAsClaude,
  copilotTranscriptPath,
  geminiDir,
  geminiWillCompress,
  hookAgent,
  hostAgentName,
  hostIsCopilot,
  hostIsDevin,
  hostIsGemini,
  hostIsOpenCode,
  isOnePerson,
  isVsCodeTranscript,
  newFilePaths,
  resetOnePersonForTests,
  said,
  savedMcpUrl,
  shellReadPath,
  signedInToLocalApp,
  stringField,
  toolFilePaths,
} from '../hooks/_host.mjs';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-host-'));
  vi.stubEnv(COPILOT_HOST_ENV, '');
  vi.stubEnv(DEVIN_HOOK_ENV, '');
  vi.stubEnv('COPILOT_HOME', join(dir, 'copilot'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  // Leave the module's last-adopted state neutral for the next test.
  adoptHookInput({});
  rmSync(dir, { recursive: true, force: true });
});

describe('which host spawned the hook', () => {
  it('reads HARBOR_HOST_AGENT at call time, one host at a time', () => {
    expect([hostIsCopilot(), hostIsGemini(), hostIsOpenCode()]).toEqual([false, false, false]);
    vi.stubEnv(COPILOT_HOST_ENV, 'copilot');
    expect([hostIsCopilot(), hostIsGemini(), hostIsOpenCode()]).toEqual([true, false, false]);
    vi.stubEnv(COPILOT_HOST_ENV, 'gemini');
    expect([hostIsCopilot(), hostIsGemini(), hostIsOpenCode()]).toEqual([false, true, false]);
    vi.stubEnv(COPILOT_HOST_ENV, 'opencode');
    expect([hostIsCopilot(), hostIsGemini(), hostIsOpenCode()]).toEqual([false, false, true]);
  });

  it('knows Devin only by its project folder variable', () => {
    expect(hostIsDevin()).toBe(false);
    vi.stubEnv(DEVIN_HOOK_ENV, '/work/repo');
    expect(hostIsDevin()).toBe(true);
  });

  it('puts Gemini and Copilot folders where their own env says, else under HOME', () => {
    vi.stubEnv('GEMINI_CLI_HOME', '/g');
    expect(geminiDir()).toBe(join('/g', '.gemini'));
    vi.stubEnv('GEMINI_CLI_HOME', '  ');
    expect(geminiDir()).toBe(join(homedir(), '.gemini'));
    expect(copilotDir()).toBe(join(dir, 'copilot'));
    vi.stubEnv('COPILOT_HOME', '');
    expect(copilotDir()).toBe(join(homedir(), '.copilot'));
  });

  it("builds Copilot's transcript path only from an id that cannot climb out", () => {
    expect(copilotTranscriptPath('abc-123')).toBe(join(dir, 'copilot', 'session-state', 'abc-123', 'events.jsonl'));
    expect(copilotTranscriptPath('../../etc')).toBe('');
    expect(copilotTranscriptPath('')).toBe('');
    expect(copilotTranscriptPath(7)).toBe('');
  });
});

describe('small readers', () => {
  it('stringField keeps strings and blanks everything else', () => {
    expect(stringField('x')).toBe('x');
    expect(stringField(undefined)).toBe('');
    expect(stringField({ a: 1 })).toBe('');
  });

  it("knows VS Code's transcript layout and nothing else", () => {
    expect(isVsCodeTranscript('/u/ws/abc/GitHub.copilot-chat/transcripts/s1.jsonl')).toBe(true);
    expect(isVsCodeTranscript('C:\\u\\ws\\GitHub.copilot-chat\\transcripts\\s1.jsonl')).toBe(true);
    expect(isVsCodeTranscript('/u/.claude/projects/x/s1.jsonl')).toBe(false);
    expect(isVsCodeTranscript(null)).toBe(false);
  });

  it("canonicalises Cursor's event names and passes others through", () => {
    expect(canonicalEvent('beforeSubmitPrompt')).toBe('UserPromptSubmit');
    expect(canonicalEvent('postToolUse')).toBe('PostToolUse');
    expect(canonicalEvent('Notification')).toBe('Notification');
    expect(canonicalEvent('')).toBe('');
    expect(canonicalEvent(3)).toBe('');
  });

  it('aliases tool names per host and never guesses for another host', () => {
    expect(canonicalTool('Shell')).toBe('Bash');
    expect(canonicalTool('exec')).toBe('exec');
    expect(canonicalTool('read_file')).toBe('read_file');
    expect(canonicalTool('')).toBe('');
    expect(canonicalTool(null)).toBe('');
    vi.stubEnv(DEVIN_HOOK_ENV, '/repo');
    expect(canonicalTool('exec')).toBe('Bash');
    expect(canonicalTool('edit')).toBe('Edit');
    vi.stubEnv(DEVIN_HOOK_ENV, '');
    vi.stubEnv(COPILOT_HOST_ENV, 'copilot');
    expect(canonicalTool('read_file')).toBe('Read');
    expect(canonicalTool('run_in_terminal')).toBe('Bash');
  });

  it('lists the files a file-tool call names, a patch naming several', () => {
    expect(toolFilePaths({ file_paths: ['/a', '', 4, '/b'] })).toEqual(['/a', '/b']);
    expect(toolFilePaths({ file_path: '/one' })).toEqual(['/one']);
    expect(toolFilePaths({ notebook_path: '/nb.ipynb' })).toEqual(['/nb.ipynb']);
    expect(toolFilePaths({})).toEqual([]);
    expect(toolFilePaths(null)).toEqual([]);
    expect(newFilePaths({ new_file_paths: ['/n', '', 1] })).toEqual(['/n']);
    expect(newFilePaths({ new_file_paths: 'nope' })).toEqual([]);
  });

  it('said hands back the sentence it was given', () => {
    expect(said('Saved.')).toBe('Saved.');
  });
});

describe('the sign-in Harbor saved', () => {
  const harborDir = join(homedir(), '.harbor');
  const authPath = join(harborDir, 'auth.json');

  afterEach(() => {
    rmSync(authPath, { force: true });
    resetOnePersonForTests();
  });

  it('reads the MCP url and the local edition off auth.json', () => {
    mkdirSync(harborDir, { recursive: true });
    expect(savedMcpUrl()).toBeNull();
    expect(signedInToLocalApp()).toBe(false);
    writeFileSync(authPath, JSON.stringify({ mcpUrl: '  http://127.0.0.1:4100/mcp  ', edition: 'local' }));
    expect(savedMcpUrl()).toBe('http://127.0.0.1:4100/mcp');
    expect(signedInToLocalApp()).toBe(true);
  });

  it('treats a blank url as no url', () => {
    mkdirSync(harborDir, { recursive: true });
    writeFileSync(authPath, JSON.stringify({ mcpUrl: '   ' }));
    expect(savedMcpUrl()).toBeNull();
  });

  it('reads isOnePerson once per run until the test reset', () => {
    mkdirSync(harborDir, { recursive: true });
    resetOnePersonForTests();
    expect(isOnePerson()).toBe(false);
    writeFileSync(authPath, JSON.stringify({ edition: 'local' }));
    expect(isOnePerson()).toBe(false);
    resetOnePersonForTests();
    expect(isOnePerson()).toBe(true);
  });
});

describe("Gemini's payload and answer", () => {
  it('renames events, built-in tools and MCP tools into Claude spelling', () => {
    const input: Record<string, unknown> = {
      hook_event_name: 'BeforeTool',
      tool_name: 'read_file',
      tool_input: { absolute_path: 'src/a.ts' },
      cwd: '/repo',
      prompt_response: 'done',
    };
    adoptGeminiInput(input);
    expect(input).toMatchObject({
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { absolute_path: 'src/a.ts', file_path: join('/repo', 'src/a.ts') },
      last_assistant_message: 'done',
    });
  });

  it('splits an MCP name by mcp_context when it has one, else at the first underscore', () => {
    const withContext: Record<string, unknown> = {
      tool_name: 'mcp_my_server_query',
      mcp_context: { server_name: 'my_server', tool_name: 'query' },
    };
    adoptGeminiInput(withContext);
    expect(withContext.tool_name).toBe('mcp__my_server__query');
    const bare: Record<string, unknown> = { tool_name: 'mcp_db_run_sql' };
    adoptGeminiInput(bare);
    expect(bare.tool_name).toBe('mcp__db__run_sql');
    const odd: Record<string, unknown> = { tool_name: 'mcp_' };
    adoptGeminiInput(odd);
    expect(odd.tool_name).toBe('mcp_');
  });

  it('leaves unknown tools, non-file inputs, and absolute paths alone', () => {
    const shell: Record<string, unknown> = { tool_name: 'run_shell_command', tool_input: { command: 'ls' } };
    adoptGeminiInput(shell);
    expect(shell).toEqual({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    const custom: Record<string, unknown> = { tool_name: 'web_fetch', tool_input: ['x'] };
    adoptGeminiInput(custom);
    expect(custom.tool_name).toBe('web_fetch');
    const write: Record<string, unknown> = { tool_name: 'write_file', tool_input: { file_path: '/abs/f' }, cwd: '/repo' };
    adoptGeminiInput(write);
    expect(write.tool_input).toEqual({ file_path: '/abs/f' });
    const nameless: Record<string, unknown> = { tool_name: 'replace', tool_input: { other: 1 } };
    adoptGeminiInput(nameless);
    expect(nameless.tool_input).toEqual({ other: 1 });
    expect(() => adoptGeminiInput(null)).not.toThrow();
  });

  it('turns a deny into a top-level decision and drops allow', () => {
    expect(
      asGeminiOutput({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'blocked' },
      }),
    ).toEqual({ decision: 'deny', reason: 'blocked' });
    expect(
      asGeminiOutput({ reason: 'outer', hookSpecificOutput: { permissionDecision: 'ask' } }),
    ).toEqual({ reason: 'outer', decision: 'ask' });
    expect(asGeminiOutput({ hookSpecificOutput: { permissionDecision: 'allow' } })).toEqual({});
  });

  it('keeps additionalContext under the Gemini event name', () => {
    expect(
      asGeminiOutput({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'rules' } }),
    ).toEqual({ hookSpecificOutput: { hookEventName: 'BeforeAgent', additionalContext: 'rules' } });
    expect(
      asGeminiOutput({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'x' } }),
    ).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'x' } });
    expect(asGeminiOutput({ hookSpecificOutput: { additionalContext: 'x' } })).toEqual({
      hookSpecificOutput: { additionalContext: 'x' },
    });
  });

  it('passes through anything that is not a Claude answer object', () => {
    expect(asGeminiOutput(null)).toBeNull();
    expect(asGeminiOutput([1])).toEqual([1]);
    expect(asGeminiOutput({ decision: 'block' })).toEqual({ decision: 'block' });
    expect(asGeminiOutput({ hookSpecificOutput: 'x' })).toEqual({ hookSpecificOutput: 'x' });
  });
});

describe("whether Gemini's PreCompress compresses", () => {
  const chat = (rows: unknown[]): string => {
    const path = join(dir, 'chat.jsonl');
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n'));
    return path;
  };

  it('always counts a manual /compress and an unreadable transcript', () => {
    expect(geminiWillCompress({ trigger: 'manual' }, '', dir)).toBe(true);
    expect(geminiWillCompress({ trigger: 'auto' }, '', dir)).toBe(true);
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: join(dir, 'missing') }, '', dir)).toBe(true);
  });

  it("compares the last answer's prompt size with half the window by default", () => {
    const small = chat([{ type: 'gemini', tokens: { input: 1000 }, model: 'gemini-2.5-pro' }, 'not json']);
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: small }, '', dir)).toBe(false);
    const big = chat([{ type: 'gemini', tokens: { input: 600000 }, model: 'gemini-2.5-pro' }]);
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: big }, '', dir)).toBe(true);
  });

  it("uses Gemma's smaller window", () => {
    const path = chat([{ type: 'gemini', tokens: { input: 200000 }, model: 'gemma-3' }]);
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: path }, '', dir)).toBe(true);
  });

  it("prefers the repo's threshold, then the person's", () => {
    const path = chat([{ type: 'gemini', tokens: { input: 200000 } }]);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: { compressionThreshold: 0.1 } }));
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: path }, '', dir)).toBe(true);
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.gemini'), { recursive: true });
    writeFileSync(join(repo, '.gemini', 'settings.json'), JSON.stringify({ model: { compressionThreshold: 0.9 } }));
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: path }, repo, dir)).toBe(false);
  });

  it('estimates from the file size before the first answer', () => {
    const path = chat([{ type: 'user', text: 'x'.repeat(100) }]);
    expect(geminiWillCompress({ trigger: 'auto', transcript_path: path }, '', dir)).toBe(false);
  });
});

describe('shellReadPath: a command that only prints a file', () => {
  it.each([
    ['cat src/a.ts', '/repo/src/a.ts'],
    ['cat a.js package.json', '/repo/a.js'],
    ["sed -n '1,80p' lib/x.ts", '/repo/lib/x.ts'],
    ['sed -n -e 10p y.ts', '/repo/y.ts'],
    ['nl -ba z.ts', '/repo/z.ts'],
    ['head -n 50 /abs/file', '/abs/file'],
    ['cd sub && cat f.txt', '/repo/sub/f.txt'],
  ])('%s reads %s', (command, expected) => {
    expect(shellReadPath(command, '/repo')).toBe(expected);
  });

  it.each([
    'cat *.ts',
    'cat $FILE',
    'sed -i s/a/b/ f',
    'sed s/a/b/ f',
    "sed -n 'r .env' f",
    'sed -n -e w f',
    'sed -n -f script.sed f',
    'grep x f',
    'cat -',
    'cat f | grep x',
    '',
  ])('%s is not a read', (command) => {
    expect(shellReadPath(command, '/repo')).toBe('');
  });

  it('is not a read for a non-string', () => {
    expect(shellReadPath(undefined, '/repo')).toBe('');
  });
});

describe("Copilot's tool inputs in Claude's keys", () => {
  it('maps path, file_text and old/new strings, never overwriting', () => {
    expect(copilotToolInputAsClaude('Write', { path: 'f', file_text: 'body' }, '/r')).toEqual({
      path: 'f',
      file_text: 'body',
      file_path: 'f',
      content: 'body',
    });
    expect(copilotToolInputAsClaude('Edit', { filePath: '/f', oldString: 'a', newString: 'b' }, '/r')).toMatchObject({
      file_path: '/f',
      old_string: 'a',
      new_string: 'b',
    });
    expect(copilotToolInputAsClaude('Edit', { file_path: '/keep', path: '/other', old_str: 'o', code: 'n' }, '/r')).toMatchObject({
      file_path: '/keep',
      old_string: 'o',
      new_string: 'n',
    });
  });

  it('reads a multi-replace as every file it edits', () => {
    const out = copilotToolInputAsClaude(
      'Edit',
      {
        replacements: [
          { filePath: 'a.ts', oldString: 'x', newString: 'y' },
          { filePath: '/abs/b.ts', newString: 'z' },
          null,
          { filePath: 'a.ts', newString: 'w' },
        ],
      },
      '/r',
    );
    expect(out).toMatchObject({ file_paths: ['/r/a.ts', '/abs/b.ts'], file_path: '/r/a.ts', new_string: 'y\nz\nw' });
    expect(out).not.toHaveProperty('old_string');
    const one = copilotToolInputAsClaude('Edit', { replacements: [{ filePath: 'a', oldString: 'o', newString: 'n' }] }, '/r');
    expect(one).toMatchObject({ old_string: 'o' });
  });

  it('reads an apply_patch as its targets, its new files and its added lines', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: new.ts',
      '+export const a = 1;',
      '*** Update File: /abs/old.ts',
      '-x',
      '+y',
      '*** Move to: moved.ts',
      '*** End Patch',
    ].join('\n');
    expect(copilotToolInputAsClaude('Edit', patch, '/r')).toEqual({
      patch,
      file_paths: ['/r/new.ts', '/abs/old.ts', '/r/moved.ts'],
      file_path: '/r/new.ts',
      new_file_paths: ['/r/new.ts', '/r/moved.ts'],
      new_string: 'export const a = 1;\ny',
    });
    expect(copilotToolInputAsClaude('Edit', { input: '*** Delete File: gone.ts' }, '/r')).toEqual({
      patch: '*** Delete File: gone.ts',
      file_paths: ['/r/gone.ts'],
      file_path: '/r/gone.ts',
      new_string: '',
    });
    expect(copilotToolInputAsClaude('Edit', 'no targets', '/r')).toEqual({ patch: 'no targets', file_paths: [], new_string: '' });
  });

  it('gives shell input that arrives another way a command', () => {
    expect(copilotToolInputAsClaude('Bash', { shellId: '1', input: 'git push{enter}{up}' }, '/r')).toEqual({
      shellId: '1',
      input: 'git push{enter}{up}',
      command: 'git push\n',
    });
    expect(copilotToolInputAsClaude('Bash', { task: { command: 'npm', args: ['run', 'deploy', 3] } }, '/r')).toEqual({
      task: { command: 'npm', args: ['run', 'deploy', 3] },
      command: 'npm run deploy',
    });
    expect(copilotToolInputAsClaude('Bash', { command: 'ls' }, '/r')).toEqual({ command: 'ls' });
    expect(copilotToolInputAsClaude('Bash', { task: null }, '/r')).toEqual({ task: null });
  });

  it('leaves other tools and non-object inputs as they came', () => {
    expect(copilotToolInputAsClaude('Grep', { pattern: 'x' }, '/r')).toEqual({ pattern: 'x' });
    expect(copilotToolInputAsClaude('Read', 'text', '/r')).toBe('text');
    expect(copilotToolInputAsClaude('Read', null, '/r')).toBeNull();
  });
});

describe('adoptHookInput', () => {
  it("normalises a Claude Code payload and names Claude by its transcript layout", () => {
    const out = adoptHookInput({
      hook_event_name: 'Stop',
      session_id: 's1',
      cwd: '/repo',
      transcript_path: '/h/.claude/projects/-repo/0123abcd-0123-4567-89ab-0123456789ab.jsonl',
      last_assistant_message: 'All done.',
    });
    expect(out).toEqual({
      agent: null,
      sessionId: 's1',
      cwd: '/repo',
      event: 'Stop',
      toolName: '',
      transcriptPath: '/h/.claude/projects/-repo/0123abcd-0123-4567-89ab-0123456789ab.jsonl',
      lastAssistantMessage: 'All done.',
      agentId: '',
    });
    expect(hookAgent()).toBeNull();
    expect(hostAgentName()).toBe('claude');
  });

  it("names Codex by its rollout transcript, and nothing for an unknown layout", () => {
    adoptHookInput({ transcript_path: '/h/.codex/sessions/2026/12/01/rollout-2026-x.jsonl' });
    expect(hostAgentName()).toBe('codex');
    adoptHookInput({ transcript_path: '/somewhere/else.jsonl' });
    expect(hostAgentName()).toBeNull();
  });

  it("reads Cursor's stamp, camelCase event, Shell tool and workspace root", () => {
    const out = adoptHookInput({
      cursor_version: '1.7',
      hook_event_name: 'preToolUse',
      tool_name: 'Shell',
      workspace_roots: ['/C:/Users/x/repo'],
    });
    expect(out).toMatchObject({ agent: 'cursor', event: 'PreToolUse', toolName: 'Bash', cwd: 'C:\\Users\\x\\repo' });
    expect(hostAgentName()).toBe('cursor');
  });

  it('names opencode from the env', () => {
    vi.stubEnv(COPILOT_HOST_ENV, 'opencode');
    expect(adoptHookInput({ cwd: '/r' }).agent).toBe('opencode');
    expect(hostAgentName()).toBe('opencode');
  });

  it('stands the Claude copy down under VS Code when the Copilot copy is installed', () => {
    const transcript = '/u/ws/h/GitHub.copilot-chat/transcripts/s1.jsonl';
    expect(adoptHookInput({ cwd: '/r', transcript_path: transcript }).standDown).toBeUndefined();
    mkdirSync(join(dir, 'copilot', 'hooks'), { recursive: true });
    writeFileSync(join(dir, 'copilot', 'hooks', 'harbor.json'), '{}');
    expect(adoptHookInput({ cwd: '/r', session_id: 's', transcript_path: transcript })).toEqual({
      agent: null,
      sessionId: '',
      cwd: '',
      event: '',
      toolName: '',
      transcriptPath: '',
      lastAssistantMessage: '',
      agentId: '',
      standDown: true,
    });
  });

  describe('under Copilot', () => {
    beforeEach(() => {
      vi.stubEnv(COPILOT_HOST_ENV, 'copilot');
    });

    it("reads a camelCase SubagentStart and keeps the parent's session", () => {
      const out = adoptHookInput({ sessionId: 'parent', transcriptPath: '/t.jsonl', agentName: 'explore', agent_id: 'sub-1' });
      expect(out).toMatchObject({ agent: 'copilot', event: 'SubagentStart', sessionId: 'parent', transcriptPath: '/t.jsonl', agentId: 'sub-1' });
    });

    it("keys a subagent's events on the parent and turns its Stop into SubagentStop", () => {
      const out = adoptHookInput({ hook_event_name: 'Stop', session_id: 'sub-1', agent_id: 'sub-1', parent_agent_id: 'parent' });
      expect(out).toMatchObject({ event: 'SubagentStop', sessionId: 'parent', agentId: 'sub-1' });
    });

    it('finds the session log on disk when the event sends no path', () => {
      expect(adoptHookInput({ hook_event_name: 'UserPromptSubmit', session_id: 's-9' }).transcriptPath).toBe('');
      const log = copilotTranscriptPath('s-9');
      mkdirSync(join(dir, 'copilot', 'session-state', 's-9'), { recursive: true });
      writeFileSync(log, '');
      expect(adoptHookInput({ hook_event_name: 'UserPromptSubmit', session_id: 's-9' }).transcriptPath).toBe(log);
    });

    it("rewrites a file tool's input and its text result", () => {
      const input: Record<string, unknown> = {
        hook_event_name: 'PostToolUse',
        session_id: 's',
        cwd: '/r',
        tool_name: 'view',
        tool_input: { path: '/r/a.ts' },
        tool_result: { text_result_for_llm: 'line one' },
      };
      expect(adoptHookInput(input).toolName).toBe('Read');
      expect(input.tool_input).toMatchObject({ file_path: '/r/a.ts' });
      expect(input.tool_response).toEqual({ type: 'text', file: { content: 'line one' } });
    });

    it("reads VS Code's empty read_file answer from disk, lazily and within its lines", () => {
      const file = join(dir, 'a.ts');
      writeFileSync(file, 'one\ntwo\nthree\nfour');
      const input: Record<string, unknown> = {
        hook_event_name: 'PostToolUse',
        session_id: 's',
        cwd: dir,
        tool_name: 'read_file',
        tool_input: { filePath: 'a.ts', startLine: 2, endLine: 3 },
        tool_response: '',
      };
      adoptHookInput(input);
      const response = input.tool_response as { file: { content: string } };
      expect(response.file.content).toBe('two\nthree');
      expect(response.file.content).toBe('two\nthree');
    });

    it('reads nothing from disk for a secret file, a folder, or a binary file', () => {
      const read = (toolInput: Record<string, unknown>): string => {
        const input: Record<string, unknown> = {
          hook_event_name: 'PostToolUse',
          cwd: dir,
          tool_name: 'read_file',
          tool_input: toolInput,
          tool_response: '',
        };
        adoptHookInput(input);
        return (input.tool_response as { file: { content: string } }).file.content;
      };
      writeFileSync(join(dir, '.env'), 'SECRET=1');
      writeFileSync(join(dir, 'bin'), 'a\u0000b');
      expect(read({ filePath: '.env' })).toBe('');
      expect(read({ filePath: '.' })).toBe('');
      expect(read({ filePath: 'bin' })).toBe('');
      expect(read({ filePath: 'missing' })).toBe('');
      expect(read({})).toBe('');
    });

    it('keeps a read answer that came with text', () => {
      const input: Record<string, unknown> = {
        hook_event_name: 'PostToolUse',
        cwd: dir,
        tool_name: 'read_file',
        tool_input: { filePath: 'a.ts' },
        tool_response: 'given text',
      };
      adoptHookInput(input);
      expect((input.tool_response as { file: { content: string } }).file.content).toBe('given text');
    });
  });

  describe("Codex's own payloads", () => {
    it('reads apply_patch as an Edit of every file it names', () => {
      const input: Record<string, unknown> = {
        turn_id: 't1',
        hook_event_name: 'PreToolUse',
        cwd: '/r',
        tool_name: 'apply_patch',
        tool_input: { command: '*** Begin Patch\n*** Update File: a.ts\n+x\n*** End Patch' },
      };
      expect(adoptHookInput(input).toolName).toBe('Edit');
      expect(input.tool_input).toMatchObject({ file_path: '/r/a.ts', file_paths: ['/r/a.ts'], new_string: 'x' });
    });

    it('keeps apply_patch as it is when there is no patch text', () => {
      expect(adoptHookInput({ turn_id: 't', tool_name: 'apply_patch', tool_input: {} }).toolName).toBe('apply_patch');
      expect(adoptHookInput({ tool_name: 'apply_patch', tool_input: { command: 'x' } }).toolName).toBe('apply_patch');
    });

    it('reads a print-only shell command after the call as a Read of that file', () => {
      const input: Record<string, unknown> = {
        transcript_path: '/h/.codex/sessions/rollout-1.jsonl',
        hook_event_name: 'PostToolUse',
        cwd: '/r',
        tool_name: 'Bash',
        tool_input: { command: "sed -n '1,20p' src/a.ts" },
        tool_response: 'export const a = 1;',
      };
      expect(adoptHookInput(input).toolName).toBe('Read');
      expect(input.tool_input).toEqual({ file_path: '/r/src/a.ts' });
      expect(input.tool_response).toEqual({ type: 'text', file: { filePath: '/r/src/a.ts', content: 'export const a = 1;' } });
    });

    it('never reads a printed secret, or an empty answer, as a Read', () => {
      const secret = { turn_id: 't', hook_event_name: 'PostToolUse', cwd: '/r', tool_name: 'Bash', tool_input: { command: 'cat a.ts .env' }, tool_response: 'x' };
      expect(adoptHookInput(secret).toolName).toBe('Bash');
      const empty = { turn_id: 't', hook_event_name: 'PostToolUse', cwd: '/r', tool_name: 'Bash', tool_input: { command: 'cat a.ts' }, tool_response: '' };
      expect(adoptHookInput(empty).toolName).toBe('Bash');
    });
  });
});
