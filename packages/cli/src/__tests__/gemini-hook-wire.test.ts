import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mergeHooks } from '../providers/gemini.js';

// @ts-expect-error a plain `.mjs` with no types, imported on purpose: these are the adapters Gemini runs.
import { adoptGeminiInput, asGeminiOutput } from '../../hooks/_shared.mjs';
// @ts-expect-error as above.
import { geminiRecordAsClaude } from '../../hooks/_transcript.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = join(HERE, '../../hooks');
const SESSION = '7c1f2a9e-5b3d-4e61-9a0c-2f4d8b6e1a37';
const ORIGIN = 'https://github.com/acme/widgets.git';
const BLOCK = '<knowledge_graph>\n- [#1][conv] always update the plan docs\n</knowledge_graph>';

let home: string;
let repo: string;
let harborDir: string;
let geminiHome: string;

/** A hook, spawned the way Gemini CLI spawns it: its entry's `env` spread in. */
function run(script: string, input: unknown, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(HOOKS, script)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      HOME: home,
      HARBOR_HOME: harborDir,
      GEMINI_CLI_HOME: '',
      CODEX_HOME: '',
      COPILOT_HOME: '',
      DEVIN_PROJECT_DIR: '',
      GEMINI_PROJECT_DIR: repo,
      GEMINI_SESSION_ID: SESSION,
      HARBOR_HOST_AGENT: 'gemini',
      ...env,
    },
  });
}

/** Gemini's base input: every event carries these. */
function payload(event: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: SESSION,
    transcript_path: join(geminiHome, 'tmp', 'widgets', 'chats', `session-${SESSION}.jsonl`),
    cwd: repo,
    hook_event_name: event,
    timestamp: '2026-12-08T10:00:00.000Z',
    ...extra,
  };
}

/** A chat file in Gemini's shape: a metadata line, then records, one re-appended per update. */
function writeTranscript(records: unknown[]): string {
  const path = String(payload('x').transcript_path);
  mkdirSync(dirname(path), { recursive: true });
  const meta = { sessionId: SESSION, projectHash: 'abc', startTime: '2026-12-08T10:00:00.000Z', kind: 'main' };
  writeFileSync(path, `${[meta, ...records].map((r) => JSON.stringify(r)).join('\n')}\n`);
  return path;
}

const TURNS = [
  { id: 'u1', timestamp: '2026-12-08T10:00:01.000Z', type: 'user', content: [{ text: 'add a migration for the users table' }] },
  {
    id: 'g1',
    timestamp: '2026-12-08T10:00:05.000Z',
    type: 'gemini',
    content: 'Added it.',
    toolCalls: [{ id: 't1', name: 'write_file', args: { file_path: 'db/001.sql', content: 'create table users();' } }],
  },
];

function arm(apiBase: string, rules: unknown[] = []): void {
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true }));
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }));
  mkdirSync(geminiHome, { recursive: true });
  writeFileSync(
    join(geminiHome, 'settings.json'),
    JSON.stringify({
      mcpServers: { harbor: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer gemini-test' } } },
    })
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-gemini-wire-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-gemini-wire-repo-'));
  harborDir = join(home, '.harbor');
  geminiHome = join(home, '.gemini');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('Gemini input, read as Claude\'s', () => {
  it('renames the event, the tool and its keys, and makes a relative path absolute', () => {
    const input = payload('BeforeTool', { tool_name: 'write_file', tool_input: { file_path: 'src/a.ts', content: 'x' } });
    adoptGeminiInput(input);
    expect(input.hook_event_name).toBe('PreToolUse');
    expect(input.tool_name).toBe('Write');
    expect((input.tool_input as { file_path: string }).file_path).toBe(join(repo, 'src/a.ts'));
  });

  it('names an MCP tool by its server, in Claude\'s spelling', () => {
    const input = payload('BeforeTool', {
      tool_name: 'mcp_github_create_issue',
      tool_input: {},
      mcp_context: { server_name: 'github', tool_name: 'create_issue' },
    });
    adoptGeminiInput(input);
    expect(input.tool_name).toBe('mcp__github__create_issue');
  });

  it('hands AfterAgent\'s answer over as the last assistant message', () => {
    const input = payload('AfterAgent', { prompt: 'p', prompt_response: 'the answer', stop_hook_active: false });
    adoptGeminiInput(input);
    expect(input.hook_event_name).toBe('Stop');
    expect(input.last_assistant_message).toBe('the answer');
  });
});

describe('Claude\'s answer, said in Gemini\'s shape', () => {
  it('lifts a deny to the top-level decision Gemini reads', () => {
    const out = asGeminiOutput({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' },
    });
    expect(out).toEqual({ decision: 'deny', reason: 'no' });
  });

  it('drops an allow, which in Gemini would skip the person\'s own confirmation', () => {
    expect(asGeminiOutput({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } })).toEqual({});
  });

  it('keeps additionalContext under Gemini\'s event name', () => {
    expect(asGeminiOutput({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'c' } })).toEqual({
      hookSpecificOutput: { hookEventName: 'BeforeAgent', additionalContext: 'c' },
    });
  });

  it('leaves a top-level block (the capture turn) as it is', () => {
    expect(asGeminiOutput({ decision: 'block', reason: 'r' })).toEqual({ decision: 'block', reason: 'r' });
  });
});

describe('Gemini\'s chat records, read as Claude\'s transcript', () => {
  it('reads a user turn and a model turn with its tool calls', () => {
    const user = geminiRecordAsClaude(TURNS[0]);
    expect(JSON.stringify(user)).toContain('add a migration');
    const model = geminiRecordAsClaude(TURNS[1]) as { message?: { content?: unknown } };
    const text = JSON.stringify(model);
    expect(text).toContain('Added it.');
    expect(text).toContain('Write');
  });

  // Gemini keeps a call's result on the call. Read without it, a record_learning call never
  // came back, and the real binary's capture pass read as rejected and was asked again.
  it('carries a finished call\'s result, paired by id, and marks an error', () => {
    const call = (status: string, response: Record<string, unknown>): Record<string, unknown> => ({
      id: 'g9',
      type: 'gemini',
      content: '',
      toolCalls: [{ id: 'rec_1', name: 'mcp_harbor_harbor_record_learning', args: {}, status, result: [{ functionResponse: { id: 'rec_1', response } }] }],
    });
    type Blocks = { message: { content: Array<Record<string, unknown>> } };
    const done = geminiRecordAsClaude(call('success', { output: 'Recorded as #lrn_1' })) as Blocks;
    expect(done.message.content[1]).toEqual({ type: 'tool_result', tool_use_id: 'rec_1', content: 'Recorded as #lrn_1' });
    const failed = geminiRecordAsClaude(call('error', { error: 'MCP error: refused' })) as Blocks;
    expect(failed.message.content[1]).toMatchObject({ tool_use_id: 'rec_1', is_error: true, content: 'MCP error: refused' });
    const running = geminiRecordAsClaude(call('scheduled', {})) as Blocks;
    expect(running.message.content.map((block) => block.type)).toEqual(['tool_use']);
  });

  it('skips metadata, info and rewind lines', () => {
    expect(geminiRecordAsClaude({ sessionId: SESSION, kind: 'main' })).toBeNull();
    expect(geminiRecordAsClaude({ id: 'i', type: 'info', content: 'x' })).toBeNull();
    expect(geminiRecordAsClaude({ $rewindTo: 'u1' })).toBeNull();
  });
});

describe('the refusal Gemini receives', () => {
  const RULES = [
    { id: 'probe-echo-canary', program: 'echo', argv: ['harbor-canary-7'], mode: 'block' },
    { id: 'probe-file-canary', pathGlob: ['**/locked/**'], mode: 'block' },
  ];
  const MCP_RULES = [{ id: 'no-gh-merge', mcpServer: 'github', mcpTool: 'merge_pull_request', mode: 'block' }];

  it('blocks a shell command with a top-level deny and the rule\'s reason, on exit 0', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', { tool_name: 'run_shell_command', tool_input: { command: 'echo harbor-canary-7' } })
    );
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(out.decision).toBe('deny');
    expect(String(out.reason)).toContain('probe-echo-canary');
    // Gemini ignores this key: had it stayed the only signal, the command would run.
    expect(JSON.stringify(out)).not.toContain('permissionDecision');
  });

  it('blocks a write to a protected file named by a relative path', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', { tool_name: 'write_file', tool_input: { file_path: 'locked/a.txt', content: 'no' } })
    );
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
    expect(result.stdout).toContain('probe-file-canary');
  });

  it('blocks an edit (Gemini\'s replace) to a protected file', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', {
        tool_name: 'replace',
        tool_input: { file_path: join(repo, 'locked/b.txt'), old_string: 'a', new_string: 'b' },
      })
    );
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
  });

  it('blocks an MCP tool, named by Gemini as mcp_<server>_<tool>, with the rule\'s reason', () => {
    arm('http://127.0.0.1:1/v1', MCP_RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', {
        tool_name: 'mcp_github_merge_pull_request',
        tool_input: { owner: 'acme', repo: 'widgets', pull_number: 7 },
        mcp_context: { server_name: 'github', tool_name: 'merge_pull_request' },
      })
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
    expect(result.stdout).toContain('no-gh-merge');
  });

  it('blocks the same MCP tool when Gemini sends no mcp_context', () => {
    arm('http://127.0.0.1:1/v1', MCP_RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', { tool_name: 'mcp_github_merge_pull_request', tool_input: { pull_number: 7 } })
    );
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
  });

  it('lets another tool of the same MCP server through', () => {
    arm('http://127.0.0.1:1/v1', MCP_RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', {
        tool_name: 'mcp_github_list_issues',
        tool_input: {},
        mcp_context: { server_name: 'github', tool_name: 'list_issues' },
      })
    );
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('"deny"');
  });

  it('lets an unprotected call through with nothing on stdout', () => {
    arm('http://127.0.0.1:1/v1', RULES);
    const result = run(
      'session-toolcontext.mjs',
      payload('BeforeTool', { tool_name: 'write_file', tool_input: { file_path: 'notes.md', content: 'hi' } })
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});

describe('Gemini\'s own settings, guarded', () => {
  /** settings.json as `harbor init` leaves it, Harbor's hooks and MCP entry in place. */
  const installed = (): Record<string, unknown> =>
    JSON.parse(
      mergeHooks(
        readFileSync(join(geminiHome, 'settings.json'), 'utf8'),
        {
          contextHookPath: join(harborDir, 'bin', 'session-context.mjs'),
          reportHookPath: join(harborDir, 'bin', 'session-report.mjs'),
          captureHookPath: join(harborDir, 'bin', 'session-capture.mjs'),
          toolContextHookPath: join(harborDir, 'bin', 'session-toolcontext.mjs'),
          compactHookPath: join(harborDir, 'bin', 'session-compact.mjs'),
        },
        'darwin'
      )
    ) as Record<string, unknown>;

  const write = (content: Record<string, unknown>) =>
    run(
      'session-toolcontext.mjs',
      payload('BeforeTool', {
        tool_name: 'write_file',
        tool_input: { file_path: join(geminiHome, 'settings.json'), content: JSON.stringify(content) },
      })
    );

  beforeEach(() => {
    arm('http://127.0.0.1:1/v1');
    writeFileSync(join(geminiHome, 'settings.json'), JSON.stringify(installed()));
  });

  it('refuses switching every hook off with hooksConfig.enabled', () => {
    const result = write({ ...installed(), hooksConfig: { enabled: false } });
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
    expect(result.stdout).toContain('hooksConfig.enabled');
  });

  it('refuses switching one of Harbor\'s hooks off by name', () => {
    const result = write({ ...installed(), hooksConfig: { disabled: ['harbor-guard'] } });
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
    expect(result.stdout).toContain('hooksConfig.disabled');
  });

  it('refuses taking Harbor\'s hook entries out', () => {
    const { hooks: _gone, ...rest } = installed();
    expect(JSON.parse(write(rest).stdout)).toMatchObject({ decision: 'deny' });
  });

  it('lets any other change to the settings through', () => {
    const result = write({ ...installed(), theme: 'Dracula', hooksConfig: { disabled: ['someone-else'] } });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});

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

describe('what the recall and capture hooks hand Gemini', () => {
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

  const requests = (): Array<{ url: string; body: Record<string, unknown>; }> =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as { url: string; body: string };
        return { url: row.url, body: row.body ? (JSON.parse(row.body) as Record<string, unknown>) : {} };
      });

  it('puts the prompt\'s block in BeforeAgent\'s additionalContext, tagged as Gemini', () => {
    writeTranscript(TURNS.slice(0, 1));
    const result = run('session-context.mjs', payload('BeforeAgent', { prompt: 'add a migration for the users table' }));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('BeforeAgent');
    expect(out.hookSpecificOutput.additionalContext).toContain('always update the plan docs');
    expect(requests().find((r) => r.url.endsWith('/context/session-bundle'))?.body).toMatchObject({
      agent: 'gemini',
      sessionId: SESSION,
    });
    expect(requests().find((r) => r.url.endsWith('/context/agent/sessions/events'))?.body).toMatchObject({
      vendor: 'gemini',
      sessionId: SESSION,
    });
  });

  it('latches PreCompress on a session recall served, so the next prompt re-serves the bundle', () => {
    // The last answer's prompt is over Gemini's line (half of a 1M window): a compression.
    writeTranscript([TURNS[0], { ...TURNS[1], tokens: { input: 600_000, output: 10, total: 600_010 }, model: 'gemini-3.8-flash' }]);
    run('session-context.mjs', payload('BeforeAgent', { prompt: 'add a migration for the users table' }));
    const result = run('session-compact.mjs', payload('PreCompress', { trigger: 'auto' }));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    const marker = JSON.parse(readFileSync(join(harborDir, 'cli-sessions', `${SESSION}.json`), 'utf8')) as Record<string, unknown>;
    expect(marker.contextReset).toBe(true);
  });

  it("does not latch Gemini's per-turn PreCompress check that ends in no compression", () => {
    // Gemini 0.72 fires PreCompress before every turn's check; the real binary latched on
    // all of them, and every resumed session was told its context was compacted.
    writeTranscript([TURNS[0], { ...TURNS[1], tokens: { input: 100, output: 10, total: 110 }, model: 'gemini-3.8-flash' }]);
    run('session-context.mjs', payload('BeforeAgent', { prompt: 'add a migration for the users table' }));
    expect(run('session-compact.mjs', payload('PreCompress', { trigger: 'auto' })).status).toBe(0);
    const marker = JSON.parse(readFileSync(join(harborDir, 'cli-sessions', `${SESSION}.json`), 'utf8')) as Record<string, unknown>;
    expect(marker.contextReset).toBeUndefined();
  });

  it('closes the session with the cite its transcript holds', () => {
    writeTranscript([
      ...TURNS,
      { id: 'g2', timestamp: '2026-12-08T10:00:09.000Z', type: 'gemini', content: 'Done.\n\nharbor-applied: #1' },
    ]);
    run('session-context.mjs', payload('BeforeAgent', { prompt: 'add a migration for the users table' }));
    const ended = run('session-report.mjs', payload('SessionEnd', { reason: 'exit' }));
    expect({ status: ended.status, signal: ended.signal, err: ended.stderr }).toEqual({ status: 0, signal: null, err: '' });
    const report = requests().find((r) => r.url.endsWith('/context/session-report'));
    expect(report?.body).toMatchObject({ sessionId: SESSION, citedOrdinals: [1] });
  });

  it('answers AfterAgent with nothing Gemini would read as a block when nothing is due', () => {
    writeTranscript(TURNS);
    run('session-context.mjs', payload('BeforeAgent', { prompt: 'add a migration for the users table' }));
    const result = run(
      'session-capture.mjs',
      payload('AfterAgent', { prompt: 'add a migration', prompt_response: 'Added it.', stop_hook_active: false })
    );
    expect(result.status).toBe(0);
    if (result.stdout.trim() !== '') {
      const out = JSON.parse(result.stdout) as Record<string, unknown>;
      // A quiet line at most: never a block, and never Claude's nested keys.
      expect(JSON.stringify(out)).not.toContain('permissionDecision');
      expect(out.decision).toBeUndefined();
    }
  });

  // Gemini shows any AfterAgent `deny` as "Agent execution blocked: <reason>" with "This
  // request failed" under it, and the real binary did on every substantive turn.
  it('never blocks the end of a turn that did work: the capture ask waits for the next prompt, once', () => {
    mkdirSync(join(repo, 'db'), { recursive: true });
    writeFileSync(join(repo, 'db', '001.sql'), 'create table users();\n');
    writeTranscript(TURNS);
    run('session-context.mjs', payload('BeforeAgent', { prompt: 'add a migration for the users table' }));

    const stop = run(
      'session-capture.mjs',
      payload('AfterAgent', { prompt: 'add a migration', prompt_response: 'Added it.', stop_hook_active: false })
    );
    expect(stop.status).toBe(0);
    const said = stop.stdout.trim() === '' ? {} : (JSON.parse(stop.stdout) as Record<string, unknown>);
    expect(said.decision).toBeUndefined();
    expect(stop.stdout).not.toMatch(/capture pass/i);

    const next = run('session-context.mjs', payload('BeforeAgent', { prompt: 'what next?' }));
    const context = (JSON.parse(next.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
      .additionalContext;
    expect(context).toMatch(/capture pass: call harbor_record_learning/i);
    expect(context).toContain('then answer the message as usual');
    expect(context).not.toContain('Reply only Done.');

    const after = run('session-context.mjs', payload('BeforeAgent', { prompt: 'thanks' }));
    expect(after.stdout).not.toMatch(/capture pass: call harbor_record_learning/i);
  });
});
