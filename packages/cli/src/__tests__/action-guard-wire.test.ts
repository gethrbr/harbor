import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { blocksFromLog } from '../commands/thread.js';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets.git';
const RULE =
  "Do not spend model or API budget on test runs or multi-run evaluations without the person's explicit approval first; state the expected cost and get a go-ahead before running them.";
const SPEND = 'node bench-run.cjs base-haiku grafana-08 claude-haiku-5-5 40';

// The stub answers the fit check from its third argument: `all` keeps every rule sent, `none`
// keeps none, `fail` answers 503 (the server could not judge).
const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const [log, rules, fit] = process.argv.slice(1);
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body }) + '\\n');
    if (req.url.includes('/context/action-fit')) {
      if (fit === 'fail') { res.writeHead(503); res.end('{}'); return; }
      const ids = fit === 'none' ? [] : JSON.parse(body).ruleIds;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: ids }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.includes('/context/action-rules') ? rules : '{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

let home: string;
let repo: string;
let harborDir: string;
let callLog: string;
let server: ChildProcess | null = null;

async function backend(rules: unknown[], fit: 'all' | 'none' | 'fail' = 'all'): Promise<void> {
  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, callLog, JSON.stringify({ success: true, data: rules }), fit],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const port = await new Promise<string>((done) => {
    server?.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: `http://127.0.0.1:${port}/v1`, origins: [ORIGIN] })
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-spend-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-spend-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(home, 'requests.jsonl');
  writeFileSync(callLog, '', 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer t' } } } })
  );
  mkdirSync(harborDir, { recursive: true });
});

afterEach(async () => {
  server?.kill();
  server = null;
  // A hook that failed open can still be writing under the home as it is removed.
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface Out {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string };
}

interface Raw {
  stdout: string;
  stderr: string;
  status: number | null;
}

function call(toolName: string, toolInput: Record<string, unknown>, session = 's1', extra: Record<string, unknown> = {}, env: Record<string, string> = {}): Raw {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      session_id: session,
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      ...extra,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, CODEX_HOME: join(home, '.codex'), ...env },
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

const parse = (raw: Raw): Out | null => (raw.stdout.trim() === '' ? null : (JSON.parse(raw.stdout) as Out));

function run(command: string, session = 's1', extra: Record<string, unknown> = {}): Out | null {
  return parse(call('Bash', { command }, session, extra));
}

const requests = (): Array<{ url: string; body: string }> =>
  readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { url: string; body: string });

describe('Claude Code: an approval prompt with the rule at the first pay-per-use command', () => {
  it('asks, names the rule and the costly part, and sends only the action', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const out = run(SPEND);
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('ask');
    const reason = out?.hookSpecificOutput?.permissionDecisionReason ?? '';
    expect(reason).toContain(RULE);
    expect(reason).toContain('claude-haiku-5-5');
    const asked = requests().filter((r) => r.url.includes('/context/action-rules'));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toContain('action=spend');
    const fit = requests().filter((r) => r.url.includes('/context/action-fit'));
    expect(fit).toHaveLength(1);
    expect(JSON.parse(fit[0]!.body)).toMatchObject({ action: 'spend', command: SPEND, ruleIds: ['ka_1'] });
    for (const r of requests().filter((x) => !x.url.includes('/context/action-fit'))) {
      expect(r.url).not.toContain('bench-run');
      expect(r.body).not.toContain('bench-run');
    }
  });

  it('redacts a credential in the command before the fit check sends it', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const key = 'sk-ant-api03-' + 'a'.repeat(80);
    run(`ANTHROPIC_API_KEY=${key} ${SPEND}`);
    const fit = requests().filter((r) => r.url.includes('/context/action-fit'));
    expect(fit).toHaveLength(1);
    expect(fit[0]!.body).not.toContain(key);
  });

  it('shows nothing when the fit check says no rule applies, and asks again on the next call', async () => {
    await backend([{ id: 'ka_1', text: RULE }], 'none');
    expect(run(SPEND)).toBeNull();
    expect(run(SPEND)).toBeNull();
    expect(requests().filter((r) => r.url.includes('/context/action-fit'))).toHaveLength(2);
  });

  it('shows nothing when the fit check cannot answer', async () => {
    await backend([{ id: 'ka_1', text: RULE }], 'fail');
    expect(run(SPEND)).toBeNull();
  });

  it('asks once per session, and again in a new session from the day cache', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    expect(run(SPEND, 's1')?.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(run(SPEND, 's1')).toBeNull();
    expect(run('python3 judge.py --model gpt-5-mini', 's1')).toBeNull();
    expect(run(SPEND, 's2')?.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(requests().filter((r) => r.url.includes('/context/action-rules'))).toHaveLength(1);
  });

  it('says nothing on a free command', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    expect(run('npm test')).toBeNull();
    expect(run('grep -rn claude-haiku-5-5 scripts/')).toBeNull();
    expect(requests().filter((r) => r.url.includes('/context/action-rules'))).toHaveLength(0);
  });

  it('says nothing when no such rule exists', async () => {
    await backend([]);
    expect(run(SPEND)).toBeNull();
    expect(run(SPEND, 's2')).toBeNull();
    // The empty answer is cached for the day too.
    expect(requests().filter((r) => r.url.includes('/context/action-rules'))).toHaveLength(1);
  });

  it('fails open when the backend cannot be reached', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] })
    );
    expect(run(SPEND)).toBeNull();
  });

  it('stays quiet in a repo where Harbor is paused off', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const cfg = JSON.parse(readFileSync(join(harborDir, 'synced-origins.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ ...cfg, pause: { global: 'off' } }));
    expect(run(SPEND)).toBeNull();
  });

  it('still asks when only capture is paused: the prompt is recall, not a record', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const cfg = JSON.parse(readFileSync(join(harborDir, 'synced-origins.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ ...cfg, pause: { global: 'capture' } }));
    expect(run(SPEND)?.hookSpecificOutput?.permissionDecision).toBe('ask');
  });
});

describe('the other hosts: the call is paused once with the rule, then runs', () => {
  it('Codex is refused once with the rule, and the same command then runs', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const out = run(SPEND, 'c1', { turn_id: 'turn-1' });
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny');
    const reason = out?.hookSpecificOutput?.permissionDecisionReason ?? '';
    expect(reason).toContain(RULE);
    expect(reason).toContain("needs the person's OK");
    expect(run(SPEND, 'c1', { turn_id: 'turn-2' })).toBeNull();
  });

  it('Cursor gets the rule in its own deny shape, once', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const raw = call('Bash', { command: SPEND }, 'u1', { cursor_version: '2026.10.01' });
    const out = JSON.parse(raw.stdout) as { permission?: string; user_message?: string };
    expect(out.permission).toBe('deny');
    expect(out.user_message).toContain(RULE);
    expect(call('Bash', { command: SPEND }, 'u1', { cursor_version: '2026.10.01' }).stdout.trim()).toBe('');
  });

  it('Devin is refused on exit code 2 with the rule on stderr', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    // Devin names its shell tool `exec` (`DEVIN_TOOL_ALIASES` reads it as Bash).
    const raw = call('exec', { command: SPEND }, 'd1', {}, { DEVIN_PROJECT_DIR: repo });
    expect(raw.status).toBe(2);
    expect(raw.stderr).toContain(RULE);
    expect(call('exec', { command: SPEND }, 'd1', {}, { DEVIN_PROJECT_DIR: repo }).status).toBe(0);
  });
});

const DEPLOY_RULE =
  'Never `gh run rerun` a failed prod deploy after master has moved: the rerun deploys its own older commit.';
const PUSH_RULE = 'Never push to a PR unless the full CI job is expected to be 100% green.';
const SEND_RULE = 'Nothing goes out without Approval status = Approved and the owner sending it.';

describe('every guarded action, by the labelled rule', () => {
  it('pauses a deploy once with a rule that names its command, and asks for the action by name', async () => {
    await backend([{ id: 'ka_d', text: DEPLOY_RULE, mode: 'never', names: ['gh run rerun'] }]);
    const out = run('cd x && gh run rerun 42603967088 --repo acme/widgets --failed 2>&1 | tail -2');
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain(DEPLOY_RULE);
    expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain('gh run rerun');
    expect(run('gh run rerun 42603967088 --failed')).toBeNull();
    const asked = requests().filter((r) => r.url.includes('/context/action-rules'));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toContain('action=deploy');
    for (const r of requests()) expect(r.url).not.toContain('42603967088');
  });

  it('keeps a rule off a call the fit check says it does not apply to', async () => {
    await backend([{ id: 'ka_d', text: DEPLOY_RULE, mode: 'never', names: ['gh run rerun'] }], 'none');
    expect(run('gh workflow run deploy-prod.yml --ref master')).toBeNull();
  });

  it('shows a rule that names nothing on every first push of a session, and never on a read', async () => {
    await backend([{ id: 'ka_p', text: PUSH_RULE, mode: 'never', names: [] }]);
    expect(run('git status && git log --oneline -3')).toBeNull();
    expect(run('cat <<EOF > notes.md\ngit push origin master\nEOF')).toBeNull();
    expect(requests().filter((r) => r.url.includes('/context/action-rules'))).toHaveLength(0);
    const out = run('git -C /tmp/r push origin feat/x');
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain(PUSH_RULE);
    expect(run('git push origin feat/x')).toBeNull();
  });

  it('asks the person in Claude Code before an MCP send a rule says needs their OK', async () => {
    await backend([{ id: 'ka_s', text: SEND_RULE, mode: 'ask', names: [] }]);
    const draft = parse(call('mcp__claude_ai_Gmail__create_draft', { to: 'a@b.co', body: 'hi' }));
    expect(draft).toBeNull();
    const out = parse(call('mcp__claude_ai_Gmail__send_message', { to: 'a@b.co', body: 'hi' }));
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain(SEND_RULE);
    const asked = requests().filter((r) => r.url.includes('/context/action-rules'));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toContain('action=send-outside');
    for (const r of requests()) expect(r.url + r.body).not.toContain('a@b.co');
    // An MCP call is judged by its tool name alone.
    const fit = requests().filter((r) => r.url.includes('/context/action-fit'));
    expect(JSON.parse(fit[0]!.body).command).toBe('mcp__claude_ai_Gmail__send_message');
  });

  it("never touches Harbor's own tools", async () => {
    await backend([{ id: 'ka_s', text: SEND_RULE, mode: 'ask', names: [] }]);
    expect(parse(call('mcp__harbor__harbor_record_learning', { content: 'never send on Friday' }))).toBeNull();
  });
});

/** The rows the guard wrote to this machine's stop log, for `harbor thread` and the desktop's approval card. */
function stopLog(): string {
  try {
    return readFileSync(join(harborDir, 'guard-stops.jsonl'), 'utf8');
  } catch {
    return '';
  }
}

const stopRows = (): Array<Record<string, unknown>> =>
  stopLog()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe('an action rule that asks the person is written to the stop log', () => {
  it('a Claude Code ask on a pay-per-use command writes one asked row, secrets masked', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const key = 'sk-ant-api03-' + 'a'.repeat(80);
    const command = `ANTHROPIC_API_KEY=${key} ${SPEND}`;
    expect(run(command, 's1')?.hookSpecificOutput?.permissionDecision).toBe('ask');
    const rows = stopRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 's1',
      outcome: 'asked',
      mode: 'hold',
      via: 'command',
      ruleId: 'ka_1',
      rule: RULE,
    });
    const subject = rows[0]!['subject'] as string;
    expect(subject).not.toContain(key);
    expect(subject).toContain(SPEND);
    expect(Number.isFinite(Date.parse(rows[0]!['at'] as string))).toBe(true);
    // `harbor thread` reads it as a held line.
    const blocks = blocksFromLog(stopLog(), 's1');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ outcome: 'asked', mode: 'hold', via: 'command', ruleId: 'ka_1', rule: RULE, subject, code: null });
  });

  it('a Claude Code ask on an MCP send writes the tool name as the subject', async () => {
    await backend([{ id: 'ka_s', text: SEND_RULE, mode: 'ask', names: [] }]);
    const tool = 'mcp__claude_ai_Gmail__send_message';
    expect(parse(call(tool, { to: 'a@b.co', body: 'hi' }, 's1'))?.hookSpecificOutput?.permissionDecision).toBe('ask');
    const rows = stopRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 's1', outcome: 'asked', mode: 'hold', via: 'mcp', subject: tool, ruleId: 'ka_s', rule: SEND_RULE });
    expect(stopLog()).not.toContain('a@b.co');
    expect(blocksFromLog(stopLog(), 's1')).toMatchObject([{ outcome: 'asked', via: 'mcp', subject: tool, rule: SEND_RULE }]);
  });

  it('writes nothing for a rule that only pauses the call (never mode)', async () => {
    await backend([{ id: 'ka_d', text: DEPLOY_RULE, mode: 'never', names: ['gh run rerun'] }]);
    expect(run('gh run rerun 42603967088 --failed', 's1')?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(stopRows()).toHaveLength(0);
  });

  it('Codex and Cursor, refused rather than asked, write no asked row', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    expect(run(SPEND, 'c1', { turn_id: 'turn-1' })?.hookSpecificOutput?.permissionDecision).toBe('deny');
    const cursor = JSON.parse(call('Bash', { command: SPEND }, 'u1', { cursor_version: '2026.10.01' }).stdout) as { permission?: string };
    expect(cursor.permission).toBe('deny');
    expect(stopRows().filter((row) => row['outcome'] === 'asked')).toHaveLength(0);
  });

  it('under a capture pause the person is still asked, and nothing is written', async () => {
    await backend([{ id: 'ka_1', text: RULE }]);
    const cfg = JSON.parse(readFileSync(join(harborDir, 'synced-origins.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ ...cfg, pause: { global: 'capture' } }));
    expect(run(SPEND, 's1')?.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(parse(call('mcp__claude_ai_Gmail__send_message', { to: 'a@b.co' }, 's2'))?.hookSpecificOutput?.permissionDecision).toBe('ask');
    expect(stopRows()).toHaveLength(0);
  });
});
