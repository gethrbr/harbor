import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(join(HERE, 'fixtures/vscode-1.142.0.json'), 'utf8')
) as {
  live_session_tools_deny_stop: Array<{ event: string; payload: Record<string, unknown> }>;
  transcript_records: Array<Record<string, unknown>>;
};

/** The recorded payloads for one event, in order, each a fresh copy. */
const payloads = (event: string): Array<Record<string, unknown>> =>
  FIXTURE.live_session_tools_deny_stop.filter((r) => r.event === event).map((r) => structuredClone(r.payload));
const recordedTool = (event: string, tool: string): Record<string, unknown> => {
  const found = payloads(event).find((p) => p.tool_name === tool);
  if (!found) throw new Error(`no recorded ${event} ${tool}`);
  return found;
};
const CWD = '/work/vscode-proj';
const SESSION = '9f8050ec-d980-42df-b3fd-82cc2d45b131';

type Adopted = {
  sessionId: string;
  cwd: string;
  event: string;
  toolName: string;
  transcriptPath: string;
  standDown?: boolean;
};

type SharedModule = {
  adoptHookInput: (input: unknown) => Adopted;
  isVsCodeTranscript: (path: unknown) => boolean;
  toolFilePaths: (toolInput: unknown) => string[];
  copilotRecordAsClaude: (record: unknown) => Record<string, unknown> | null;
  scrapeSessionTranscript: (path: string, finalMessage?: string) => { ordinals: number[] } | null;
  sessionEditedRepoFiles: (path: string, root: string, cwd: string) => boolean;
  sessionRanWritingCommand: (path: string) => boolean;
};

let home: string;
let copilotHome: string;
let shared: SharedModule;

/** Fresh modules under a throwaway HOME, so no real config on this machine is read. */
async function load(env: Record<string, string> = {}): Promise<void> {
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('COPILOT_HOME', copilotHome);
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('DEVIN_PROJECT_DIR', '');
  vi.stubEnv('HARBOR_HOST_AGENT', '');
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the hook's own file.
  shared = (await import('../../hooks/_shared.mjs')) as SharedModule;
}

/** VS Code's transcript, at the kind of path VS Code keeps it, from records in its shape. */
function writeVsCodeTranscript(records: unknown[]): string {
  const dir = join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'abc', 'GitHub.copilot-chat', 'transcripts');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${SESSION}.jsonl`);
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return path;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-copilot-vscode-'));
  copilotHome = join(home, '.copilot');
  await load({ HARBOR_HOST_AGENT: 'copilot' });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('VS Code\'s tool names, in Claude\'s spelling', () => {
  it('names the four recorded tools as the CLI\'s hooks name them', () => {
    const named = (tool: string) => shared.adoptHookInput(recordedTool('PreToolUse', tool)).toolName;
    expect(named('run_in_terminal')).toBe('Bash');
    expect(named('read_file')).toBe('Read');
    expect(named('create_file')).toBe('Write');
    expect(named('replace_string_in_file')).toBe('Edit');
    const listing = { ...recordedTool('PreToolUse', 'read_file'), tool_name: 'list_dir', tool_input: { path: CWD } };
    expect(shared.adoptHookInput(listing).toolName).toBe('list_dir');
  });

  it('leaves them alone from a host that is not Copilot', async () => {
    await load();
    expect(shared.adoptHookInput(recordedTool('PreToolUse', 'run_in_terminal')).toolName).toBe('run_in_terminal');
  });

  it('keeps the terminal command where the shell arm reads it', () => {
    const input = recordedTool('PreToolUse', 'run_in_terminal');
    shared.adoptHookInput(input);
    expect(input.tool_input).toMatchObject({ command: 'echo hello' });
  });
});

describe('VS Code\'s file tools, in Claude\'s input keys', () => {
  it('maps the recorded create and replace onto file_path, content and old/new_string', () => {
    const create = recordedTool('PreToolUse', 'create_file');
    const replace = recordedTool('PreToolUse', 'replace_string_in_file');
    shared.adoptHookInput(create);
    shared.adoptHookInput(replace);
    expect(create.tool_input).toMatchObject({ file_path: `${CWD}/notes.txt`, content: 'hi\n' });
    expect(replace.tool_input).toMatchObject({ file_path: `${CWD}/notes.txt`, old_string: 'hi\n', new_string: 'bye\n' });
  });

  // Input schemas from Copilot Chat 0.70.0's bundle; no live run used these.
  it('names every file a multi-replace touches, and its one old_string only when there is one', () => {
    const input = {
      hook_event_name: 'PreToolUse',
      session_id: SESSION,
      cwd: CWD,
      tool_name: 'multi_replace_string_in_file',
      tool_input: {
        explanation: 'two files',
        replacements: [
          { filePath: `${CWD}/a.ts`, oldString: 'x', newString: 'y' },
          { filePath: 'locked/b.ts', oldString: 'p', newString: 'q' },
          { filePath: `${CWD}/a.ts`, oldString: 'm', newString: 'n' },
        ],
      },
    };
    expect(shared.adoptHookInput(input).toolName).toBe('Edit');
    expect(input.tool_input).toMatchObject({
      file_path: `${CWD}/a.ts`,
      file_paths: [`${CWD}/a.ts`, `${CWD}/locked/b.ts`],
      new_string: 'y\nq\nn',
    });
    expect(input.tool_input).not.toHaveProperty('old_string');
    expect(shared.toolFilePaths(input.tool_input)).toHaveLength(2);
  });

  it('reads an insert-edit\'s code and a notebook edit\'s new code as the change', () => {
    const insert = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: CWD, tool_name: 'insert_edit_into_file', tool_input: { filePath: `${CWD}/a.ts`, code: 'const a = 1;', explanation: 'x' } };
    const notebook = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: CWD, tool_name: 'edit_notebook_file', tool_input: { filePath: `${CWD}/n.ipynb`, cellId: 'c1', newCode: 'print(1)', editType: 'edit' } };
    expect(shared.adoptHookInput(insert).toolName).toBe('Edit');
    expect(shared.adoptHookInput(notebook).toolName).toBe('Edit');
    expect(insert.tool_input).toMatchObject({ file_path: `${CWD}/a.ts`, new_string: 'const a = 1;' });
    expect(notebook.tool_input).toMatchObject({ file_path: `${CWD}/n.ipynb`, new_string: 'print(1)' });
  });

  it('reads VS Code\'s apply_patch, which wraps the patch as `input`, as the CLI\'s', () => {
    const input = {
      hook_event_name: 'PreToolUse',
      session_id: SESSION,
      cwd: CWD,
      tool_name: 'apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: locked/c.txt\n+no\n*** End Patch\n', explanation: 'x' },
    };
    expect(shared.adoptHookInput(input).toolName).toBe('Edit');
    expect(input.tool_input).toMatchObject({ file_paths: [`${CWD}/src/a.ts`, `${CWD}/locked/c.txt`], new_string: 'y\nno' });
  });
});

describe('what VS Code\'s read_file read', () => {
  it('reads from disk the lines the agent read', () => {
    const file = join(home, 'plan.md');
    writeFileSync(file, 'one\ntwo\nthree\nfour\n');
    const input: Record<string, unknown> = { ...recordedTool('PostToolUse', 'read_file'), cwd: home, tool_input: { filePath: file, startLine: 2, endLine: 3 } };
    expect(input.tool_response).toBe('');
    shared.adoptHookInput(input);
    expect(input.tool_response).toEqual({ type: 'text', file: { content: 'two\nthree' } });
  });

  // Review: the read ran at the hook's entry, before the gates that send most calls
  // home (an unbound repo, a paused one), up to 512 KB off disk on every read.
  it('reads the lines when they are asked for, once, not when the payload arrives', () => {
    const file = join(home, 'plan.md');
    writeFileSync(file, 'before');
    const input: Record<string, unknown> = { ...recordedTool('PostToolUse', 'read_file'), cwd: home, tool_input: { filePath: file } };
    shared.adoptHookInput(input);
    const content = () => (input.tool_response as { file: { content: string } }).file.content;
    writeFileSync(file, 'after');
    expect(content()).toBe('after');
    writeFileSync(file, 'later');
    expect(content()).toBe('after');
  });

  it('reads the whole file when no lines are named, and against the session\'s folder', () => {
    writeFileSync(join(home, 'plan.md'), 'one\ntwo');
    const input: Record<string, unknown> = { ...recordedTool('PostToolUse', 'read_file'), cwd: home, tool_input: { filePath: 'plan.md' } };
    shared.adoptHookInput(input);
    expect(input.tool_response).toEqual({ type: 'text', file: { content: 'one\ntwo' } });
  });

  it('opens no secret file, no folder and no binary, and reads nothing before the tool runs', () => {
    writeFileSync(join(home, '.env'), 'TOKEN=abc');
    writeFileSync(join(home, 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const read = (filePath: string) => {
      const input: Record<string, unknown> = { ...recordedTool('PostToolUse', 'read_file'), cwd: home, tool_input: { filePath } };
      shared.adoptHookInput(input);
      return (input.tool_response as { file: { content: string } }).file.content;
    };
    expect(read(join(home, '.env'))).toBe('');
    expect(read(home)).toBe('');
    expect(read(join(home, 'logo.png'))).toBe('');
    const before = { ...recordedTool('PreToolUse', 'read_file'), cwd: home, tool_input: { filePath: join(home, '.env') } };
    shared.adoptHookInput(before);
    expect(before).not.toHaveProperty('tool_response');
  });
});

describe('VS Code\'s transcript, read as Claude Code\'s', () => {
  it('parses each tool request\'s JSON-string arguments into Claude\'s keys', () => {
    const record = FIXTURE.transcript_records.find(
      (r) => r.type === 'assistant.message' && JSON.stringify(r).includes('replace_string_in_file')
    );
    expect(typeof ((record?.data as { toolRequests: Array<{ arguments: unknown }> }).toolRequests[0]!.arguments)).toBe('string');
    expect(shared.copilotRecordAsClaude(record)).toMatchObject({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Edit', input: { file_path: `${CWD}/notes.txt`, old_string: 'hi\n', new_string: 'bye\n' } },
        ],
      },
    });
  });

  it('reads the session\'s edits and commands from it', () => {
    const path = writeVsCodeTranscript(FIXTURE.transcript_records);
    expect(shared.sessionEditedRepoFiles(path, CWD, CWD)).toBe(true);
    expect(shared.sessionEditedRepoFiles(path, '/work/elsewhere', '/work/elsewhere')).toBe(false);
  });

  it('counts the cite in the agent\'s final message', () => {
    const cited = [
      ...FIXTURE.transcript_records,
      { type: 'assistant.message', data: { messageId: 'm', content: 'Done.\n\nharbor-applied: #2', toolRequests: [] }, timestamp: '2026-10-19T08:01:09.000Z' },
    ];
    expect(shared.scrapeSessionTranscript(writeVsCodeTranscript(cited))?.ordinals).toEqual([2]);
  });
});

describe('VS Code\'s MCP tool names', () => {
  type McpModule = { mcpCallOf: (name: unknown, input: unknown) => { server: string | null; tool: string } | null };
  const loadMcp = async (): Promise<McpModule> =>
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    (await import('../../hooks/_mcp-guardrail.mjs')) as McpModule;

  // Names from VS Code 1.142.0's own code (`mcp_` + the server's name + `_` + the tool), not
  // yet seen on a hook: the live model never called one.
  it('reads Harbor\'s tools as VS Code names them, and a second server sharing the prefix', async () => {
    const { mcpCallOf } = await loadMcp();
    expect(mcpCallOf('mcp_harbor_harbor_get_knowledge', {})).toMatchObject({ server: 'harbor', tool: 'harbor_get_knowledge' });
    expect(mcpCallOf('mcp_harbor2_harbor_record_learning', {})).toMatchObject({ tool: 'harbor_record_learning' });
  });

  it('splits at a configured server\'s prefix, hyphens and cut included', async () => {
    mkdirSync(copilotHome, { recursive: true });
    writeFileSync(join(copilotHome, 'mcp-config.json'), JSON.stringify({ mcpServers: { 'my tools': { type: 'http', url: 'http://x' } } }));
    const { mcpCallOf } = await loadMcp();
    expect(mcpCallOf('mcp_github-mcp-se_merge_pull_request', {})).toMatchObject({ server: 'github-mcp-server', tool: 'merge_pull_request' });
    expect(mcpCallOf('mcp_my_tools_run_query', {})).toMatchObject({ server: 'my tools', tool: 'run_query' });
  });

  it('reads no VS Code name as MCP from any other host', async () => {
    await load();
    const { mcpCallOf } = await loadMcp();
    expect(mcpCallOf('mcp_harbor_harbor_get_knowledge', {})).toBeNull();
  });
});

describe('Harbor\'s Claude Code hooks, run by VS Code beside its Copilot ones', () => {
  const claudeCopy = () => {
    const input = payloads('UserPromptSubmit')[0]!;
    expect(shared.isVsCodeTranscript(input.transcript_path)).toBe(true);
    return input;
  };
  const installCopilotHooks = () => {
    mkdirSync(join(copilotHome, 'hooks'), { recursive: true });
    writeFileSync(join(copilotHome, 'hooks', 'harbor.json'), '{"version":1,"hooks":{}}');
  };

  it('stand down when Harbor\'s Copilot file is there to run instead', async () => {
    await load();
    installCopilotHooks();
    expect(shared.adoptHookInput(claudeCopy())).toMatchObject({ standDown: true, sessionId: '', cwd: '', event: '' });
  });

  it('run when they are all this person has', async () => {
    await load();
    expect(shared.adoptHookInput(claudeCopy())).toMatchObject({ sessionId: SESSION, event: 'UserPromptSubmit' });
  });

  it('leave the Copilot copy and a Claude Code session alone', async () => {
    installCopilotHooks();
    expect(shared.adoptHookInput(claudeCopy())).toMatchObject({ sessionId: SESSION });
    await load();
    const claude = { ...claudeCopy(), transcript_path: join(home, '.claude', 'projects', '-work', `${SESSION}.jsonl`) };
    expect(shared.adoptHookInput(claude)).toMatchObject({ sessionId: SESSION });
  });
});
