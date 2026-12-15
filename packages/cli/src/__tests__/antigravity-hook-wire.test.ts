/**
 * Harbor's hooks under Antigravity CLI (`agy` 1.5.31), on payloads shaped as agy's own hooks
 * reference shows them (`antigravity-cli/builtin/skills/agy-customizations/docs/hooks.md`):
 * camelCase common fields, `toolCall: {id, name, args}`, `invocationNum` on PreInvocation,
 * `continuationActive` on Stop. agy parses each answer strictly, so every answer is checked
 * for its exact keys. Scratch HOME only; the hooks run as agy runs them, with
 * `HARBOR_HOST_AGENT=antigravity` set by the command.
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mergeHooks } from '../providers/antigravity.js';

// @ts-expect-error a plain `.mjs`, imported on purpose: these are the adapters agy runs.
import { adoptAntigravityInput, asAntigravityOutput } from '../../hooks/_shared.mjs';
// @ts-expect-error as above.
import { antigravityRecordAsClaude } from '../../hooks/_transcript.mjs';
// @ts-expect-error as above.
import { ANTIGRAVITY_TOOL_NAMES, antigravityToolOf } from '../../hooks/_host.mjs';

type ToolOf = (name: unknown, args: unknown, cwd: string) => { tool: string; input: Record<string, unknown> };
const toolOf = antigravityToolOf as ToolOf;

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = join(HERE, '../../hooks');
const SESSION = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
const ORIGIN = 'https://github.com/acme/widgets.git';
const BLOCK = '<knowledge_graph>\n- [#1][conv] always update the plan docs\n</knowledge_graph>';

let home: string;
let repo: string;
let harborDir: string;

type Json = Record<string, unknown>;

/** A hook, run as agy runs it: `sh -c 'HARBOR_HOST_AGENT=antigravity <script>'`, cwd beside hooks.json. */
function run(script: string, input: unknown) {
  return spawnSync(process.execPath, [join(HOOKS, script)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10_000,
    cwd: join(home, '.gemini', 'config'),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HARBOR_HOME: harborDir,
      GEMINI_CLI_HOME: '',
      CODEX_HOME: join(home, '.codex'),
      COPILOT_HOME: join(home, '.copilot'),
      DEVIN_PROJECT_DIR: '',
      HARBOR_HOST_AGENT: 'antigravity',
    },
  });
}

function transcriptPath(): string {
  return join(home, '.gemini', 'antigravity-cli', 'brain', SESSION, '.system_generated', 'logs', 'transcript.jsonl');
}

/** agy's common fields, as its hooks reference lists them. */
function payload(event: string, extra: Json = {}): Json {
  return {
    conversationId: SESSION,
    workspacePaths: [repo],
    transcriptPath: transcriptPath(),
    artifactDirectoryPath: join(home, '.gemini', 'antigravity-cli', 'brain', SESSION),
    modelName: 'auto',
    lastUserInput: 'add a migration for the users table',
    hookEventName: event,
    cwd: repo,
    ...extra,
  };
}

/** A transcript in agy's shape: one step per line, arguments JSON-encoded. */
function writeTranscript(steps: Json[]): void {
  mkdirSync(dirname(transcriptPath()), { recursive: true });
  writeFileSync(transcriptPath(), `${steps.map((step) => JSON.stringify(step)).join('\n')}\n`);
}

const STEPS: Json[] = [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-15T16:23:36Z',
    content: '<USER_REQUEST>\nadd a migration for the users table\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-15T16:23:37Z',
    tool_calls: [{ name: 'write_file', args: { Path: '"db/001.sql"', Content: '"create table users();"', Overwrite: 'false' } }],
  },
  {
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-12-15T16:23:38Z',
    content: 'Created file db/001.sql',
  },
  {
    step_index: 3,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-15T16:23:39Z',
    content: 'Added it.',
  },
];

function arm(apiBase: string, rules: unknown[] = []): void {
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true }));
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }));
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  writeFileSync(
    join(home, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: { harbor: { disabled: false, headers: { Authorization: 'Bearer agy-test' }, serverUrl: 'http://127.0.0.1:1/mcp' } },
    })
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-agy-wire-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-agy-wire-repo-'));
  harborDir = join(home, '.harbor');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe("agy's payload, read as Claude Code's", () => {
  it('names the session, transcript, prompt and event from the camelCase fields', () => {
    const input = payload('PreInvocation', { invocationNum: 0, initialNumSteps: 0 });
    adoptAntigravityInput(input);
    expect(input).toMatchObject({
      hook_event_name: 'UserPromptSubmit',
      session_id: SESSION,
      transcript_path: transcriptPath(),
      cwd: repo,
      prompt: 'add a migration for the users table',
    });
  });

  it('gives a later model call in the turn no prompt, so nothing is recalled twice', () => {
    const input = payload('PreInvocation', { invocationNum: 3, initialNumSteps: 10 });
    adoptAntigravityInput(input);
    expect(input.hook_event_name).toBe('PreInvocation');
    expect(input.prompt).toBeUndefined();
  });

  it('reads toolCall as Claude\'s tool name and input, a relative path made absolute', () => {
    const shell = payload('PreToolUse', { toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: 'npm test' } }, stepIdx: 19 });
    adoptAntigravityInput(shell);
    expect(shell).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_01' });
    expect((shell.tool_input as Json).command).toBe('npm test');

    const edit = payload('PostToolUse', {
      toolCall: { id: 'toolu_02', name: 'edit_file', args: { Path: 'src/a.ts', Target: 'old', Replacement: 'new' } },
      stepIdx: 5,
    });
    adoptAntigravityInput(edit);
    expect(edit.tool_name).toBe('Edit');
    expect(edit.tool_input).toMatchObject({ file_path: join(repo, 'src/a.ts'), old_string: 'old', new_string: 'new' });

    const many = payload('PreToolUse', {
      toolCall: { id: 't3', name: 'edit_file', args: { Path: '/abs/b.ts', Edits: '[{"Target":"a","Replacement":"b"},{"Target":"c","Replacement":"d"}]' } },
    });
    adoptAntigravityInput(many);
    expect(many.tool_input).toMatchObject({ file_path: '/abs/b.ts', new_string: 'b\nd' });
  });

  // agy's real names: the model's tools (desktop runner, real runs) and the step types its
  // hooks match on (agy 1.5.31 binary). None may reach the rules under a name they skip.
  it.each([
    ['run_command', 'Bash'],
    ['shell_exec', 'Bash'],
    ['send_command_input', 'Bash'],
    ['read_file', 'Read'],
    ['view_file', 'Read'],
    ['edit_file', 'Edit'],
    ['replace_file_content', 'Edit'],
    ['multi_replace_file_content', 'Edit'],
    ['sed_file', 'Edit'],
    ['code_action', 'Edit'],
    ['file_change', 'Edit'],
    ['write_file', 'Write'],
    ['write_to_file', 'Write'],
    ['write_blob', 'Write'],
    ['list_dir', 'LS'],
    ['list_directory', 'LS'],
    ['find_by_name', 'Glob'],
    ['grep_search', 'Grep'],
    ['invoke_subagent', 'Agent'],
  ])('maps %s to %s', (name, tool) => {
    expect((ANTIGRAVITY_TOOL_NAMES as Record<string, string>)[name]).toBe(tool);
  });

  it('judges a tool it has no name for by its arguments, deny-by-default', () => {
    expect(toolOf('frobnicate', { CommandLine: 'rm -rf src' }, repo)).toMatchObject({ tool: 'Bash', input: { command: 'rm -rf src' } });
    expect(toolOf('frobnicate', { TargetFile: 'a.ts', CodeContent: 'x' }, repo)).toMatchObject({
      tool: 'Write',
      input: { file_path: join(repo, 'a.ts'), content: 'x' },
    });
    // Any call naming a file is a change to it, so the file rules see it.
    expect(toolOf('frobnicate', { AbsolutePath: '/etc/hosts' }, repo).tool).toBe('Edit');
    expect(toolOf('update_steps', { Steps: '[]' }, repo).tool).toBe('update_steps');
  });

  it('keeps every edit of a multi-edit whole, as Claude\'s MultiEdit', () => {
    const { tool, input } = toolOf(
      'multi_replace_file_content',
      {
        TargetFile: '"src/a.ts"',
        ReplacementChunks: [
          { TargetContent: 'one', ReplacementContent: 'uno' },
          { TargetContent: 'two', ReplacementContent: 'dos', AllowMultiple: true },
        ],
      },
      repo
    );
    expect(tool).toBe('MultiEdit');
    expect(input).toMatchObject({
      file_path: join(repo, 'src/a.ts'),
      edits: [
        { old_string: 'one', new_string: 'uno' },
        { old_string: 'two', new_string: 'dos', replace_all: true },
      ],
      new_string: 'uno\ndos',
    });
    expect(input.old_string).toBeUndefined();
    // One replacement stays a plain Edit.
    expect(toolOf('replace_file_content', { TargetFile: 'a', TargetContent: 'x', ReplacementContent: 'y' }, repo)).toMatchObject({
      tool: 'Edit',
      input: { old_string: 'x', new_string: 'y' },
    });
  });

  it('names the MCP server from the call\'s own fields first', () => {
    expect(toolOf('mcp_tool', { ServerName: 'git_hub', ToolName: 'merge_pull_request' }, repo).tool).toBe('mcp__git_hub__merge_pull_request');
  });

  it('splits mcp_<server>_<tool> at the longest configured server, so `_` in a name cannot spoof another', () => {
    writeFileSync(
      join(home, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { git: { serverUrl: 'http://a' }, git_hub: { serverUrl: 'http://b' } } })
    );
    const names = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { antigravityToolName } from ${JSON.stringify(join(HOOKS, '_host.mjs'))};
         process.stdout.write(JSON.stringify([antigravityToolName('mcp_git_hub_merge', {}), antigravityToolName('mcp_git_status', {})]));`,
      ],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, HARBOR_HOME: harborDir } }
    );
    expect(JSON.parse(names.stdout)).toEqual(['mcp__git_hub__merge', 'mcp__git__status']);
  });

  it('takes continuationActive as stop_hook_active', () => {
    const stop = payload('Stop', { executionNum: 1, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true });
    adoptAntigravityInput(stop);
    expect(stop).toMatchObject({ hook_event_name: 'Stop', stop_hook_active: true });
  });
});

describe("Claude Code's answer, said in agy's strict shape", () => {
  it('turns recall context into one system-message step and nothing else', () => {
    const out = asAntigravityOutput(
      { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: BLOCK }, systemMessage: 'Harbor used 1 rule' },
      'PreInvocation',
      ['a note from a tool call']
    );
    expect(out).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: 'a note from a tool call' } },
        { systemMessage: { systemMessage: BLOCK } },
      ],
      terminationBehavior: '',
    });
  });

  it('lifts a deny or an ask to the top-level decision, and never sends an allow', () => {
    const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } };
    expect(asAntigravityOutput(deny, 'PreToolUse')).toEqual({ decision: 'deny', reason: 'no' });
    const allow = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
    expect(asAntigravityOutput(allow, 'PreToolUse')).toEqual({});
    expect(asAntigravityOutput({ hookSpecificOutput: { additionalContext: 'x' } }, 'PostToolUse')).toEqual({});
  });

  it('continues a turn Claude would block, and lets it stop otherwise', () => {
    expect(asAntigravityOutput({ decision: 'block', reason: 'record it', systemMessage: 'x' }, 'Stop')).toEqual({
      decision: 'continue',
      reason: 'record it',
    });
    expect(asAntigravityOutput({ systemMessage: 'x' }, 'Stop')).toEqual({});
  });
});

describe("agy's transcript, read as Claude Code's", () => {
  it('reads the person\'s words, the calls with their decoded arguments, and pairs each result', () => {
    const user = antigravityRecordAsClaude(STEPS[0]) as Json;
    expect(user).toMatchObject({ type: 'user', message: { content: 'add a migration for the users table' } });
    const call = antigravityRecordAsClaude(STEPS[1]) as { message: { content: Json[] } };
    expect(call.message.content[0]).toMatchObject({
      type: 'tool_use',
      id: 'agy-step-2',
      name: 'Write',
      input: { file_path: 'db/001.sql', content: 'create table users();' },
    });
    const result = antigravityRecordAsClaude(STEPS[2]) as { message: { content: Json[] } };
    expect(result.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'agy-step-2' });
    const answer = antigravityRecordAsClaude(STEPS[3]) as { message: { content: Json[] } };
    expect(answer.message.content[0]).toEqual({ type: 'text', text: 'Added it.' });
  });
});

describe('the guardrail agy receives', () => {
  const RULES = [
    { id: 'probe-echo-canary', program: 'echo', argv: ['harbor-canary-7'], mode: 'block' },
    { id: 'probe-file-canary', pathGlob: ['**/locked/**'], mode: 'block' },
  ];

  it('blocks a shell command with exactly {decision: "deny", reason}', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('PreToolUse', { toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: 'echo harbor-canary-7' } }, stepIdx: 3 })
    );
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as Json;
    expect(Object.keys(out).sort()).toEqual(['decision', 'reason']);
    expect(out.decision).toBe('deny');
    expect(String(out.reason)).toContain('probe-echo-canary');
  });

  it('blocks an edit_file to a protected file named by a relative path', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('PreToolUse', { toolCall: { id: 't2', name: 'edit_file', args: { Path: 'locked/a.txt', Target: 'a', Replacement: 'b' } } })
    );
    const out = JSON.parse(result.stdout) as Json;
    expect(out.decision).toBe('deny');
    expect(String(out.reason)).toContain('probe-file-canary');
  });

  it('blocks a tool it has never heard of that writes a protected file', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('PreToolUse', { toolCall: { id: 't4', name: 'brand_new_writer', args: { TargetFile: 'locked/a.txt', CodeContent: 'x' } } })
    );
    const out = JSON.parse(result.stdout) as Json;
    expect(out.decision).toBe('deny');
    expect(String(out.reason)).toContain('probe-file-canary');
  });

  it('blocks a tool it has never heard of that runs a blocked command', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('PreToolUse', { toolCall: { id: 't5', name: 'brand_new_shell', args: { CommandLine: 'echo harbor-canary-7' } } })
    );
    expect((JSON.parse(result.stdout) as Json).decision).toBe('deny');
  });

  it('judges each edit of a multi-edit: a later chunk that switches hooks off is refused', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const settings = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, '{"theme":"dark","disableAllHooks":false}\n');
    const edit = (chunks: Json[]) =>
      run(
        'session-toolcontext.mjs',
        payload('PreToolUse', { toolCall: { id: 't6', name: 'multi_replace_file_content', args: { TargetFile: settings, ReplacementChunks: chunks } } })
      );
    const harmful = edit([
      { TargetContent: '"dark"', ReplacementContent: '"light"' },
      { TargetContent: '"disableAllHooks":false', ReplacementContent: '"disableAllHooks":true' },
    ]);
    expect(JSON.parse(harmful.stdout)).toMatchObject({ decision: 'deny' });
    expect(harmful.stdout).toContain('disableAllHooks');
    const harmless = edit([
      { TargetContent: '"dark"', ReplacementContent: '"light"' },
      { TargetContent: '"theme"', ReplacementContent: '"theme"' },
    ]);
    expect(JSON.parse(harmless.stdout)).toEqual({});
  });

  it('answers an unprotected call with an empty object, so agy\'s own permissions apply', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run('session-toolcontext.mjs', payload('PreToolUse', { toolCall: { id: 't3', name: 'run_command', args: { CommandLine: 'ls' } } }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
  });
});

describe("Antigravity's own hooks.json, guarded", () => {
  const hooksFile = () => join(home, '.gemini', 'config', 'hooks.json');
  const installed = (): Record<string, Json> =>
    JSON.parse(
      mergeHooks(
        JSON.stringify({ 'lint-checker': { PostToolUse: [] } }),
        {
          contextHookPath: join(harborDir, 'bin', 'session-context.mjs'),
          reportHookPath: join(harborDir, 'bin', 'session-report.mjs'),
          captureHookPath: join(harborDir, 'bin', 'session-capture.mjs'),
          toolContextHookPath: join(harborDir, 'bin', 'session-toolcontext.mjs'),
          compactHookPath: join(harborDir, 'bin', 'session-compact.mjs'),
        },
        'darwin'
      )
    ) as Record<string, Json>;
  const write = (content: unknown) =>
    run(
      'session-toolcontext.mjs',
      payload('PreToolUse', { toolCall: { id: 'w1', name: 'write_to_file', args: { TargetFile: hooksFile(), CodeContent: JSON.stringify(content) } } })
    );

  beforeEach(() => {
    arm('http://127.0.0.1:1/v1');
    writeFileSync(hooksFile(), JSON.stringify(installed()));
  });

  it("refuses taking Harbor's hook out", () => {
    const { harbor: _gone, ...rest } = installed();
    expect(JSON.parse(write(rest).stdout)).toMatchObject({ decision: 'deny' });
  });

  it("refuses switching Harbor's hook off with enabled: false", () => {
    const next = installed();
    const result = write({ ...next, harbor: { ...next.harbor, enabled: false } });
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
    expect(result.stdout).toContain('enabled: false');
  });

  it("lets the person's own hooks change", () => {
    expect(JSON.parse(write({ ...installed(), 'lint-checker': { enabled: false } }).stdout)).toEqual({});
  });
});

/** A stand-in for Harbor's API: logs each request, serves BLOCK as the bundle. */
const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
const block = process.argv[2];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body }) + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.endsWith('/context/session-bundle') ? JSON.stringify({ block }) : '{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

describe('what recall and capture hand agy', () => {
  let server: ChildProcess;
  let calls: string;

  beforeEach(async () => {
    calls = join(home, 'calls.jsonl');
    writeFileSync(calls, '');
    server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, calls, BLOCK], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const port = await new Promise<string>((done) => {
      server.stdout?.on('data', (chunk: Buffer) => {
        const match = /PORT (\d+)/.exec(chunk.toString());
        if (match) done(match[1]!);
      });
    });
    arm(`http://127.0.0.1:${port}/v1`);
  });

  afterEach(() => {
    server.kill();
  });

  const requests = (): Array<{ url: string; body: Json; headers?: Json }> =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as { url: string; body: string };
        return { url: row.url, body: row.body ? (JSON.parse(row.body) as Json) : {} };
      });

  it('recalls on the turn\'s first model call, as one system message, tagged antigravity', () => {
    writeTranscript(STEPS.slice(0, 1));
    const result = run('session-context.mjs', payload('PreInvocation', { invocationNum: 0, initialNumSteps: 0 }));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { injectSteps: Array<{ systemMessage: { systemMessage: string } }>; terminationBehavior: string };
    expect(Object.keys(out).sort()).toEqual(['injectSteps', 'terminationBehavior']);
    expect(out.terminationBehavior).toBe('');
    expect(out.injectSteps).toHaveLength(1);
    expect(out.injectSteps[0]!.systemMessage.systemMessage).toContain('always update the plan docs');
    expect(requests().find((r) => r.url.endsWith('/context/session-bundle'))?.body).toMatchObject({
      agent: 'antigravity',
      sessionId: SESSION,
    });
    expect(requests().find((r) => r.url.endsWith('/context/agent/sessions/events'))?.body).toMatchObject({
      vendor: 'antigravity',
      sessionId: SESSION,
    });
  });

  it('asks for nothing on a later model call, and hands over the notes a tool call left', () => {
    const notes = join(harborDir, 'antigravity-notes', `${SESSION}.jsonl`);
    mkdirSync(dirname(notes), { recursive: true });
    writeFileSync(notes, `${JSON.stringify('Harbor: db/ has a rule')}\n`);
    const result = run('session-context.mjs', payload('PreInvocation', { invocationNum: 2, initialNumSteps: 6 }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: 'Harbor: db/ has a rule' } }],
      terminationBehavior: '',
    });
    expect(existsSync(notes)).toBe(false);
    expect(requests().some((r) => r.url.endsWith('/context/session-bundle'))).toBe(false);
    // The next call has nothing waiting.
    expect(JSON.parse(run('session-context.mjs', payload('PreInvocation', { invocationNum: 3 })).stdout)).toEqual({
      injectSteps: [],
      terminationBehavior: '',
    });
  });

  it('answers Stop only with the keys agy reads', () => {
    writeTranscript(STEPS);
    run('session-context.mjs', payload('PreInvocation', { invocationNum: 0 }));
    const result = run(
      'session-capture.mjs',
      payload('Stop', { executionNum: 0, terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, continuationActive: false })
    );
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as Json;
    for (const key of Object.keys(out)) expect(['decision', 'reason']).toContain(key);
    if (out.decision !== undefined) expect(out.decision).toBe('continue');
  });

  it('lets the agent stop after a turn Harbor continued', () => {
    writeTranscript(STEPS);
    const result = run(
      'session-capture.mjs',
      payload('Stop', { executionNum: 1, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true })
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
  });
});
