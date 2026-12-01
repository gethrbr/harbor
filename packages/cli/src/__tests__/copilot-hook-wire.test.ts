import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = join(HERE, '../../hooks');
const FIXTURE = JSON.parse(
  readFileSync(join(HERE, 'fixtures/copilot-1.0.98.json'), 'utf8')
) as {
  live_session_guardrail_mcp_subagent_capture: Array<{ event: string; payload: Record<string, unknown> }>;
  transcript_records_trimmed: Array<Record<string, unknown>>;
};
const VSCODE = JSON.parse(
  readFileSync(join(HERE, 'fixtures/vscode-1.142.0.json'), 'utf8')
) as {
  live_session_tools_deny_stop: Array<{ event: string; payload: Record<string, unknown> }>;
  transcript_records: Array<Record<string, unknown>>;
};
const VSCODE_CWD = '/work/vscode-proj';
const PARENT = '335964e6-16ce-4c4b-abaf-c5435cca30da';
const SUBAGENT = '2f7527fd-e2f1-431d-a1a6-ceb936599a54';
const ORIGIN = 'https://github.com/acme/widgets.git';
const BLOCK = '<knowledge_graph>\n- [#1][conv] always update the plan docs\n</knowledge_graph>';

/** A recorded payload, retargeted at this test's repo: the paths were scrubbed. */
function recorded(event: string, pick: (p: Record<string, unknown>) => boolean = () => true): Record<string, unknown> {
  const found = FIXTURE.live_session_guardrail_mcp_subagent_capture.find((r) => r.event === event && pick(r.payload));
  if (!found) throw new Error(`no recorded ${event}`);
  return { ...structuredClone(found.payload), cwd: repo };
}

/** VS Code's scrubbed folder, swapped for this test's repo everywhere it appears. */
function intoRepo<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).split(VSCODE_CWD).join(repo)) as T;
}

/** A payload VS Code recorded, retargeted at this test's repo. */
function vscodeRecorded(event: string, pick: (p: Record<string, unknown>) => boolean = () => true): Record<string, unknown> {
  const found = VSCODE.live_session_tools_deny_stop.find((r) => r.event === event && pick(r.payload));
  if (!found) throw new Error(`no recorded VS Code ${event}`);
  return intoRepo(structuredClone(found.payload));
}

/** VS Code's transcript, at the kind of path VS Code keeps it, retargeted at this test's repo. */
function writeVsCodeTranscript(sessionId: string, records: unknown[]): string {
  const dir = join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'abc', 'GitHub.copilot-chat', 'transcripts');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  writeFileSync(path, `${records.map((r) => JSON.stringify(intoRepo(r))).join('\n')}\n`);
  return path;
}

let home: string;
let repo: string;
let harborDir: string;
let copilotHome: string;

/** The hook, spawned under Copilot's variable, as Copilot spawns it. */
function run(script: string, input: unknown, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(HOOKS, script)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      HARBOR_HOME: harborDir,
      COPILOT_HOME: copilotHome,
      CODEX_HOME: '',
      DEVIN_PROJECT_DIR: '',
      HARBOR_HOST_AGENT: 'copilot',
      ...env,
    },
  });
}

/** Copilot's transcript for `sessionId`, where Copilot keeps it, from recorded records. */
function writeTranscript(sessionId: string, records: unknown[]): string {
  const dir = join(copilotHome, 'session-state', sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'events.jsonl');
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return path;
}

/** The recorded session up to (not including) the capture pass's forced turn. */
const BEFORE_CAPTURE = FIXTURE.transcript_records_trimmed.slice(
  0,
  FIXTURE.transcript_records_trimmed.findIndex((r) =>
    String((r.data as { content?: unknown }).content ?? '').startsWith('Harbor capture pass')
  )
);

function arm(apiBase: string, rules: unknown[] = []): void {
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true }));
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }));
  mkdirSync(copilotHome, { recursive: true });
  writeFileSync(
    join(copilotHome, 'mcp-config.json'),
    JSON.stringify({
      mcpServers: {
        harbor: { tools: ['*'], type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer copilot-test' } },
      },
    })
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-copilot-wire-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-copilot-wire-repo-'));
  harborDir = join(home, '.harbor');
  copilotHome = join(home, '.copilot');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('the refusal Copilot receives', () => {
  const RULES = [
    { id: 'probe-echo-canary', program: 'echo', argv: ['harbor-canary-7'], mode: 'block' },
    { id: 'probe-file-canary', pathGlob: ['**/locked/**'], mode: 'block' },
  ];

  it('is Claude\'s nested deny with the rule\'s reason, on exit 0', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run('session-toolcontext.mjs', recorded('PreToolUse', (p) => p.tool_name === 'Bash'));
    expect(result.status).toBe(0);
    const inner = (JSON.parse(result.stdout) as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput;
    expect(inner).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(inner.permissionDecisionReason).toContain('probe-echo-canary');
  });

  it('stays that form from a Devin shell, which would otherwise take exit 2', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run('session-toolcontext.mjs', recorded('PreToolUse', (p) => p.tool_name === 'Bash'), {
      DEVIN_PROJECT_DIR: repo,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
  });

  it('refuses a patch whose SECOND file a rule protects', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const patch = {
      ...recorded('PreToolUse', (p) => p.tool_name === 'Edit'),
      tool_input: '*** Begin Patch\n*** Add File: notes.md\n+hi\n*** Add File: locked/a.txt\n+no\n*** End Patch\n',
    };
    const result = run('session-toolcontext.mjs', patch);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    expect(result.stdout).toContain('probe-file-canary');
    // The control: the same patch from a host that is not Copilot names no file.
    expect(run('session-toolcontext.mjs', patch, { HARBOR_HOST_AGENT: '' }).stdout).toBe('');
  });

  it('lets an unprotected call through with nothing on stdout', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run('session-toolcontext.mjs', recorded('PreToolUse', (p) => p.tool_name === 'Edit'));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('runs a patch over two guarded files once the person has allowed both', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const patch = {
      ...recorded('PreToolUse', (p) => p.tool_name === 'Edit'),
      tool_input: '*** Begin Patch\n*** Update File: locked/a.txt\n+a\n*** Update File: locked/b.txt\n+b\n*** End Patch\n',
    };
    const grantsFile = join(harborDir, 'allow-once.json');
    const grants = () =>
      existsSync(grantsFile) ? (JSON.parse(readFileSync(grantsFile, 'utf8')) as { entries: Array<{ code: string }> }).entries : [];
    /** The person types `harbor allow-once <code>`: the grant it leaves. */
    const allow = (code: string) => {
      const at = Date.now();
      const entry = { code, ruleId: 'probe-file-canary', reason: 'test', at: new Date(at).toISOString(), expiresAt: new Date(at + 600_000).toISOString() };
      writeFileSync(grantsFile, JSON.stringify({ entries: [...grants(), entry] }));
    };
    const refusedCode = (stdout: string) => /Code ([A-Z0-9]+)\./.exec(stdout)?.[1] ?? '';

    const first = refusedCode(run('session-toolcontext.mjs', patch).stdout);
    expect(first).not.toBe('');
    allow(first);
    const second = run('session-toolcontext.mjs', patch).stdout;
    expect(JSON.parse(second)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    const next = refusedCode(second);
    expect(next).not.toBe(first);
    // Refused again, so the first grant is still waiting: nothing ran.
    expect(grants().map((g) => g.code)).toEqual([first]);
    allow(next);
    expect(run('session-toolcontext.mjs', patch).stdout).toBe('');
    expect(grants()).toEqual([]);
  });

  // A patch that ADDS a migration is the change `edit-applied-migration` sends people to.
  it('reads a file the patch adds as a Write, so an Edit-only rule lets a new migration through', () => {
    arm('http://127.0.0.1:1/v1', [{ id: 'edit-applied-migration', mode: 'block' }]);
    const migration = 'prisma/migrations/20261019000000_add_widgets/migration.sql';
    const patch = (op: string) => ({
      ...recorded('PreToolUse', (p) => p.tool_name === 'Edit'),
      tool_input: `*** Begin Patch\n*** ${op} File: ${migration}\n+CREATE TABLE widgets ();\n*** End Patch\n`,
    });
    expect(run('session-toolcontext.mjs', patch('Add')).stdout).toBe('');
    // The control: the same rule refuses a patch that changes that migration.
    expect(run('session-toolcontext.mjs', patch('Update')).stdout).toContain('edit-applied-migration');
  });

  it('refuses a command typed into a running shell with write_bash or write_powershell', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const typed = (tool: string, input: string) => ({
      ...recorded('PreToolUse', (p) => p.tool_name === 'Bash'),
      tool_name: tool,
      tool_input: { shellId: 'shell-1', input, delay: 5 },
    });
    for (const tool of ['write_bash', 'write_powershell']) {
      const result = run('session-toolcontext.mjs', typed(tool, 'echo harbor-canary-7{enter}'));
      expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
      expect(result.stdout).toContain('probe-echo-canary');
      expect(run('session-toolcontext.mjs', typed(tool, 'y{enter}')).stdout).toBe('');
    }
  });
});

describe('the capture pass on Copilot', () => {
  it('forces its turn on the session\'s Stop, from the session\'s own transcript', () => {
    arm('http://127.0.0.1:1/v1');
    const transcript = writeTranscript(PARENT, BEFORE_CAPTURE);
    const stop = { ...recorded('Stop', (p) => p.agent_id === undefined), transcript_path: transcript, stop_hook_active: false };
    const result = run('session-capture.mjs', stop);
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { decision: string; reason: string };
    expect(out.decision).toBe('block');
    expect(out.reason).toMatch(/^Harbor capture pass/);
  });

  it('says nothing to a subagent stopping, and writes no latch for it', () => {
    arm('http://127.0.0.1:1/v1');
    writeTranscript(PARENT, BEFORE_CAPTURE);
    const subagentStop = recorded('Stop', (p) => p.agent_id === SUBAGENT);
    const result = run('session-capture.mjs', subagentStop);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(existsSync(join(harborDir, 'capture', `${PARENT}.json`))).toBe(false);
    expect(existsSync(join(harborDir, 'capture', `${SUBAGENT}.json`))).toBe(false);
  });
});

describe('VS Code\'s agent mode, through the same hook file', () => {
  const RULES = [
    { id: 'probe-echo-canary', program: 'echo', argv: ['harbor-canary-7'], mode: 'block' },
    { id: 'probe-file-canary', pathGlob: ['**/locked/**'], mode: 'block' },
  ];
  const terminal = (command: string) => {
    const call = vscodeRecorded('PreToolUse', (p) => p.tool_name === 'run_in_terminal');
    return { ...call, tool_input: { ...(call.tool_input as Record<string, unknown>), command } };
  };

  it('refuses a terminal command a rule blocks, with the rule\'s reason', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run('session-toolcontext.mjs', terminal('echo harbor-canary-7'));
    expect(result.status).toBe(0);
    const inner = (JSON.parse(result.stdout) as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput;
    expect(inner).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(inner.permissionDecisionReason).toContain('probe-echo-canary');
    expect(run('session-toolcontext.mjs', terminal('echo hello')).stdout).toBe('');
    // The control: the name map is what refuses it. Unmapped, the call matches no arm.
    expect(run('session-toolcontext.mjs', terminal('echo harbor-canary-7'), { HARBOR_HOST_AGENT: '' }).stdout).toBe('');
  });

  it('refuses the same command sent to a running terminal or run as a new task', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const base = vscodeRecorded('PreToolUse', (p) => p.tool_name === 'run_in_terminal');
    const sent = (command: string) => ({ ...base, tool_name: 'send_to_terminal', tool_input: { id: '0f8fad5b-d9cb-469f-a165-70867728950e', command } });
    const task = (command: string, args: string[]) => ({
      ...base,
      tool_name: 'create_and_run_task',
      tool_input: { workspaceFolder: repo, task: { label: 'probe', type: 'shell', command, args } },
    });
    for (const call of [sent('echo harbor-canary-7'), task('echo', ['harbor-canary-7'])]) {
      const result = run('session-toolcontext.mjs', call);
      expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
      expect(result.stdout).toContain('probe-echo-canary');
    }
    expect(run('session-toolcontext.mjs', sent('echo hello')).stdout).toBe('');
    expect(run('session-toolcontext.mjs', task('npm', ['test'])).stdout).toBe('');
  });

  it('refuses an edit to a file a rule protects', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const replace = vscodeRecorded('PreToolUse', (p) => p.tool_name === 'replace_string_in_file');
    const locked = { ...replace, tool_input: { ...(replace.tool_input as Record<string, unknown>), filePath: join(repo, 'locked', 'a.txt') } };
    const result = run('session-toolcontext.mjs', locked);
    expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    expect(result.stdout).toContain('probe-file-canary');
    expect(run('session-toolcontext.mjs', replace).stdout).toBe('');
  });

  // VS Code names Harbor's tools `mcp_harbor_<tool>` (read from its code). Unparsed, a Harbor
  // call from a folder never connected to Harbor went out with this workspace's context.
  it('refuses a Harbor tool, in VS Code\'s spelling, in a folder Harbor is off in', () => {
    arm('http://127.0.0.1:1/v1');
    const call = { ...vscodeRecorded('PreToolUse', (p) => p.tool_name === 'read_file'), tool_name: 'mcp_harbor_harbor_get_knowledge', tool_input: { taskContext: 'probe' } };
    const elsewhere = { ...call, cwd: home };
    const result = run('session-toolcontext.mjs', elsewhere);
    expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    expect(result.stdout).toContain('Harbor is off in this folder');
    expect(run('session-toolcontext.mjs', call).stdout).not.toContain('Harbor is off in this folder');
  });

  it('forces the capture turn in the nested form VS Code reads, beside the CLI\'s', () => {
    arm('http://127.0.0.1:1/v1');
    const session = String(vscodeRecorded('Stop').session_id);
    const transcript = writeVsCodeTranscript(session, VSCODE.transcript_records);
    const result = run('session-capture.mjs', { ...vscodeRecorded('Stop'), transcript_path: transcript });
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { decision: string; reason: string; hookSpecificOutput: Record<string, unknown> };
    expect(out).toMatchObject({ decision: 'block', reason: expect.stringMatching(/^Harbor capture pass/) });
    expect(out.hookSpecificOutput).toEqual({ hookEventName: 'Stop', decision: 'block', reason: out.reason });
  });
});

/**
 * The stub API runs in its OWN process: `spawnSync` blocks this one's event loop, so an
 * in-process server could never answer the hook (`recall-redelivery.test.ts`).
 */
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

describe('what the recall hooks hand Copilot', () => {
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

  const requests = (): Array<{ url: string; body: Record<string, unknown> }> =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as { url: string; body: string };
        return { url: row.url, body: row.body ? (JSON.parse(row.body) as Record<string, unknown>) : {} };
      });

  it('puts the prompt\'s block at the top level for the CLI and nested for VS Code', () => {
    writeTranscript(PARENT, BEFORE_CAPTURE.slice(0, 2));
    const result = run('session-context.mjs', recorded('UserPromptSubmit', (p) => p.agent_id === undefined));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['additionalContext', 'hookSpecificOutput']);
    expect(out.additionalContext).toContain('always update the plan docs');
    expect(out.hookSpecificOutput).toEqual({ hookEventName: 'UserPromptSubmit', additionalContext: out.additionalContext });
    const bundle = requests().find((r) => r.url.endsWith('/context/session-bundle'));
    expect(bundle?.body).toMatchObject({ agent: 'copilot', sessionId: PARENT });
    const row = requests().find((r) => r.url.endsWith('/context/agent/sessions/events'));
    expect(row?.body).toMatchObject({ vendor: 'copilot', sessionId: PARENT, event: 'UserPromptSubmit' });
  });

  it('stays silent on a subagent\'s own prompt, and asks the server nothing', () => {
    const result = run('session-context.mjs', recorded('UserPromptSubmit', (p) => p.agent_id === SUBAGENT));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(requests()).toEqual([]);
    expect(existsSync(join(harborDir, 'cli-sessions', `${SUBAGENT}.json`))).toBe(false);
  });

  it('hands a subagent its parent\'s block at both levels', () => {
    writeTranscript(PARENT, BEFORE_CAPTURE.slice(0, 2));
    run('session-context.mjs', recorded('UserPromptSubmit', (p) => p.agent_id === undefined));
    const result = run('session-context.mjs', recorded('SubagentStart'));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['additionalContext', 'hookSpecificOutput']);
    expect(out.additionalContext).toContain('always update the plan docs');
    expect(out.hookSpecificOutput).toEqual({ hookEventName: 'SubagentStart', additionalContext: out.additionalContext });
  });

  // The report has no `transcript_path` on Copilot's SessionEnd; it finds the file where
  // Copilot keeps it, and the cite in it is read rather than reported as nothing.
  it('closes the session with the cite its transcript holds', () => {
    const cited = [
      ...BEFORE_CAPTURE,
      { type: 'assistant.message', data: { content: 'Done.\n\nharbor-applied: #1', toolRequests: [] }, timestamp: '2026-10-18T17:42:11.000Z' },
    ];
    writeTranscript(PARENT, cited);
    run('session-context.mjs', recorded('UserPromptSubmit', (p) => p.agent_id === undefined));
    const end = recorded('SessionEnd');
    expect(end).not.toHaveProperty('transcript_path');
    expect(run('session-report.mjs', end).status).toBe(0);
    const report = requests().find((r) => r.url.endsWith('/context/session-report'));
    expect(report?.body).toMatchObject({ sessionId: PARENT, citedOrdinals: [1] });
  });

  it('hands VS Code\'s prompt the block, both levels', () => {
    const result = run('session-context.mjs', vscodeRecorded('UserPromptSubmit'));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.additionalContext).toContain('always update the plan docs');
    expect(requests().find((r) => r.url.endsWith('/context/session-bundle'))?.body).toMatchObject({ agent: 'copilot' });
  });

  it('lets Harbor\'s Claude Code copy stand down in VS Code beside the Copilot one', () => {
    const prompt = vscodeRecorded('UserPromptSubmit');
    mkdirSync(join(copilotHome, 'hooks'), { recursive: true });
    writeFileSync(join(copilotHome, 'hooks', 'harbor.json'), '{"version":1,"hooks":{}}');
    const quiet = run('session-context.mjs', prompt, { HARBOR_HOST_AGENT: '' });
    expect(quiet.status).toBe(0);
    expect(quiet.stdout).toBe('');
    expect(requests()).toEqual([]);
    rmSync(join(copilotHome, 'hooks', 'harbor.json'));
    const alone = run('session-context.mjs', prompt, { HARBOR_HOST_AGENT: '' });
    expect(alone.stdout).toContain('always update the plan docs');
  });
});
