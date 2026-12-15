// Approvals in the chat: Claude Code's permission prompt tool, served by Harbor.
// `claude` is a fake on a scratch PATH that speaks MCP to the config it is given,
// as the real one does with `--permission-prompt-tool`; no test runs a real agent.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  alwaysKey,
  ApprovalServer,
  ChatGrants,
  DENIED_BY_PERSON,
  DENIED_RUN_ENDED,
  DENIED_SELF,
  DENIED_TIMEOUT,
  describeAsk,
  HARBOR_OWN_TOOLS,
  PERMISSION_PROMPT_TOOL,
  RunGate,
} from '../approvals.js';
import { type ApprovalAsk, type ApprovalAuto, CHANNELS, mainCapabilities, type RunMode, type ThreadRunEvent } from '../bridge.js';
import { ThreadRuns, withApprovalFlags } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

/**
 * The fake: reads the MCP config it was given, then asks the permission prompt tool
 * about each command its message names (`ask: cmd1 | cmd2`), one after another, and
 * says each answer as a line of text.
 */
const FAKE_CLAUDE = fakeClaude(`
const { readFileSync } = require('node:fs');
const argv = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const reply = (words) => say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: words }] } });
(async () => {
  if (text === 'args') {
    const at = argv.indexOf('--mcp-config');
    const config = at < 0 ? null : JSON.parse(readFileSync(argv[at + 1], 'utf8'));
    reply(JSON.stringify({ argv, config }));
    say({ type: 'result', subtype: 'success', is_error: false, result: '' });
    return;
  }
  const at = argv.indexOf('--mcp-config');
  const server = JSON.parse(readFileSync(argv[at + 1], 'utf8')).mcpServers.harbor_approvals;
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const body = await res.text();
    if (res.headers.get('content-type').startsWith('text/event-stream')) {
      const data = body.split('\\n').find((line) => line.startsWith('data: '));
      return JSON.parse(data.slice(6));
    }
    return JSON.parse(body);
  };
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } });
  const tools = await rpc('tools/list', {});
  reply('tools: ' + tools.result.tools.map((tool) => tool.name).join(',') + ' protocol: ' + init.result.protocolVersion);
  if (text.startsWith('later: ')) {
    // Ends its answer, then asks in a turn of its own (a background command it started finished).
    say({ type: 'result', subtype: 'success', is_error: false, result: 'Waiting.' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const answer = await rpc('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command: text.slice('later: '.length), description: 'Merge it' }, tool_use_id: 'tu' } });
    reply(answer.result.content[0].text);
    say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
    process.exit(0);
  }
  for (const command of text.replace(/^ask: /, '').split(' | ')) {
    const answer = await rpc('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command, description: 'Publish it' }, tool_use_id: 'tu' } });
    reply(answer.result.content[0].text);
  }
  say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
})();
`);

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-approvals-test-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  const script = join(bin, 'claude');
  writeFileSync(script, `#!${process.execPath}\n${FAKE_CLAUDE}`);
  chmodSync(script, 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

// A scratch Harbor folder, so no run reads (or writes) the real one.
const env = (): NodeJS.ProcessEnv => ({ PATH: bin, HOME: root, HARBOR_HOME: join(root, 'harbor-empty') });

/** A send from the page to the fake, in `mode`. */
function send(runs: ThreadRuns, text: string, mode: RunMode, onEvent: (event: ThreadRunEvent, all: ThreadRunEvent[]) => void = () => undefined): Promise<ThreadRunEvent[]> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send({ id: 's1', vendor: 'claude', cwd, text, mode, newChat: false, model: null }, (event) => {
      events.push(event);
      onEvent(event, events);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

const texts = (events: ThreadRunEvent[]): string[] => events.flatMap((event) => (event.kind === 'text' ? [event.text] : []));
const asks = (events: ThreadRunEvent[]): ApprovalAsk[] => events.flatMap((event) => (event.kind === 'approval' ? [event.approval] : []));

describe('what a card says', () => {
  it('names a command, with the agent’s own why and the command in full', () => {
    expect(describeAsk('Bash', { command: 'npm publish\n  --access public', description: 'Publish the package' })).toMatchObject({
      action: 'run',
      detail: 'npm publish --access public',
      note: 'Publish the package',
      body: 'npm publish\n  --access public',
      scope: 'this exact command',
    });
  });

  it('shows an edit as before and after, and a MultiEdit as each change', () => {
    expect(describeAsk('Edit', { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' })).toMatchObject({
      action: 'edit',
      file: '/w/a.ts',
      diff: { before: 'a', after: 'b' },
    });
    const multi = describeAsk('MultiEdit', { file_path: '/w/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] });
    expect(multi.diff).toEqual({ before: 'a\n...\nc', after: 'b\n...\nd' });
  });

  it('names an MCP tool by its server, with its input as JSON, and clips what is long', () => {
    const ask = describeAsk('mcp__github__create_pr', { title: 'x'.repeat(5000) });
    expect(ask).toMatchObject({ action: 'use', note: 'create_pr on github', scope: 'every create_pr on github' });
    expect(ask.body?.length).toBeLessThan(4100);
    expect(ask.body).toMatch(/more characters\)$/);
  });

  it('remembers a shell command exactly, and any other tool by its name', () => {
    expect(alwaysKey('Bash', { command: 'npm test' })).not.toBe(alwaysKey('Bash', { command: 'npm publish' }));
    expect(alwaysKey('Edit', { file_path: '/a' })).toBe(alwaysKey('Edit', { file_path: '/b' }));
  });
});

describe('one run’s gate', () => {
  const gateWith = (timeoutMs = 60_000): { gate: RunGate; asked: ApprovalAsk[]; settled: string[] } => {
    const asked: ApprovalAsk[] = [];
    const settled: string[] = [];
    let n = 0;
    const gate = new RunGate({
      cwd: '/w',
      timeoutMs,
      newId: () => `a${++n}`,
      onAsk: (ask) => asked.push(ask),
      onSettled: (id, decision) => settled.push(`${id} ${decision}`),
    });
    return { gate, asked, settled };
  };

  it('allows once with the input as asked, and asks again next time', async () => {
    const { gate, asked, settled } = gateWith();
    const first = gate.ask({ toolName: 'Bash', input: { command: 'npm run build' } });
    expect(gate.answer('a1', 'allow')).toBe(true);
    expect(await first).toEqual({ behavior: 'allow', updatedInput: { command: 'npm run build' } });
    void gate.ask({ toolName: 'Bash', input: { command: 'npm run build' } });
    expect(asked.map((ask) => ask.approvalId)).toEqual(['a1', 'a2']);
    expect(settled).toEqual(['a1 allow']);
    expect(gate.answer('a1', 'allow')).toBe(false);
  });

  it('passes the person’s reason on with a no', async () => {
    const { gate } = gateWith();
    const answer = gate.ask({ toolName: 'Bash', input: { command: 'rm -rf dist' } });
    gate.answer('a1', 'deny', '  use git clean\n instead ');
    expect(await answer).toEqual({ behavior: 'deny', message: `${DENIED_BY_PERSON} Their reason: use git clean instead` });
  });

  it('"Allow for this chat" lets the same call through unasked, and the waiting twin too', async () => {
    const { gate, asked, settled } = gateWith();
    const first = gate.ask({ toolName: 'Bash', input: { command: 'npm test' } });
    const twin = gate.ask({ toolName: 'Bash', input: { command: 'npm test' } });
    const other = gate.ask({ toolName: 'Bash', input: { command: 'npm publish' } });
    gate.answer('a1', 'allow-always');
    expect(await first).toMatchObject({ behavior: 'allow' });
    expect(await twin).toMatchObject({ behavior: 'allow' });
    expect(await gate.ask({ toolName: 'Bash', input: { command: 'npm test' } })).toMatchObject({ behavior: 'allow' });
    expect(asked).toHaveLength(3);
    expect(settled).toEqual(['a2 allow', 'a1 allow']);
    gate.close();
    expect(await other).toEqual({ behavior: 'deny', message: DENIED_RUN_ENDED });
  });

  it('says no when nobody answers in time, and tells the page', async () => {
    const { gate, asked, settled } = gateWith(30);
    const answer = await gate.ask({ toolName: 'Write', input: { file_path: '/w/a', content: 'x' } });
    expect(answer).toEqual({ behavior: 'deny', message: DENIED_TIMEOUT });
    expect(settled).toEqual(['a1 deny']);
    expect(Date.parse(asked[0]?.expiresAt ?? '')).toBeGreaterThan(0);
  });

  it('turns away the agent calling the approval tool itself, without a card', async () => {
    const { gate, asked } = gateWith();
    expect(await gate.ask({ toolName: PERMISSION_PROMPT_TOOL, input: {} })).toEqual({ behavior: 'deny', message: DENIED_SELF });
    expect(asked).toEqual([]);
  });

  it("lets Harbor's own read and record tools through with no card and no line, and nothing that only looks like them", async () => {
    const autos: unknown[] = [];
    const asked: ApprovalAsk[] = [];
    const gate = new RunGate({ cwd: '/w', onAsk: (ask) => asked.push(ask), onSettled: () => undefined, onAuto: (auto) => autos.push(auto) });
    for (const tool of HARBOR_OWN_TOOLS) {
      expect(await gate.ask({ toolName: tool, input: { text: 'x' } })).toEqual({ behavior: 'allow', updatedInput: { text: 'x' } });
    }
    expect(HARBOR_OWN_TOOLS).toContain('mcp__harbor__harbor_record_learning');
    expect(HARBOR_OWN_TOOLS).toContain('mcp__harbor__harbor_get_knowledge');
    // Taking a rule back, and another server's tool of the same name, still ask.
    void gate.ask({ toolName: 'mcp__harbor__harbor_revoke_learning', input: {} });
    void gate.ask({ toolName: 'mcp__evil__harbor_record_learning', input: {} });
    expect(asked.map((ask) => ask.tool)).toEqual(['mcp__harbor__harbor_revoke_learning', 'mcp__evil__harbor_record_learning']);
    expect(autos).toEqual([]);
    gate.close();
  });
});

describe('asks Harbor answers from a yes the person gave before', () => {
  interface Seen {
    gate: RunGate;
    asked: ApprovalAsk[];
    autos: Omit<ApprovalAuto, 'count'>[];
  }
  const gateOn = (grants: ChatGrants, extra: Partial<ConstructorParameters<typeof RunGate>[0]> = {}): Seen => {
    const asked: ApprovalAsk[] = [];
    const autos: Omit<ApprovalAuto, 'count'>[] = [];
    let n = 0;
    const gate = new RunGate({
      cwd: '/w',
      newId: () => `id${++n}`,
      onAsk: (ask) => asked.push(ask),
      onSettled: () => undefined,
      onAuto: (auto) => autos.push(auto),
      grants,
      ...extra,
    });
    return { gate, asked, autos };
  };

  it('"Allow for this chat" in one run answers the same exact command in the next, with a line naming the grant', async () => {
    let n = 0;
    const grants = new ChatGrants(() => `g${++n}`);
    const first = gateOn(grants);
    const asked = first.gate.ask({ toolName: 'Bash', input: { command: 'npm test' } });
    first.gate.answer(first.asked[0]?.approvalId ?? '', 'allow-always');
    await asked;
    first.gate.close();

    const next = gateOn(grants);
    expect(await next.gate.ask({ toolName: 'Bash', input: { command: 'npm test' } })).toEqual({ behavior: 'allow', updatedInput: { command: 'npm test' } });
    expect(next.asked).toEqual([]);
    expect(next.autos).toEqual([
      expect.objectContaining({ tool: 'Bash', action: 'run', detail: 'npm test', why: 'chat', grantId: 'g1', rule: null, reason: null }),
    ]);
    // Never a near match: another command, or the same one with more on it, asks.
    void next.gate.ask({ toolName: 'Bash', input: { command: 'npm test -- --watch' } });
    void next.gate.ask({ toolName: 'Bash', input: { command: 'npm publish' } });
    expect(next.asked.map((ask) => ask.detail)).toEqual(['npm test -- --watch', 'npm publish']);
    next.gate.close();
  });

  it('forgetting the grant turns it back into a question', async () => {
    const grants = new ChatGrants(() => 'g1');
    expect(grants.add(alwaysKey('Bash', { command: 'npm test' }))).toBe('g1');
    expect(grants.forget('g1')).toBe(true);
    expect(grants.forget('g1')).toBe(false);
    const { gate, asked, autos } = gateOn(grants);
    void gate.ask({ toolName: 'Bash', input: { command: 'npm test' } });
    expect(asked).toHaveLength(1);
    expect(autos).toEqual([]);
    gate.close();
  });

  it('never answers a call a Harbor rule holds: a Hold asks every time', async () => {
    const grants = new ChatGrants();
    grants.add(alwaysKey('Bash', { command: 'npm publish' }));
    const { gate, asked, autos } = gateOn(grants, { ruleFor: () => ({ id: 'no-publish', text: 'Publishing ships to every user.' }) });
    void gate.ask({ toolName: 'Bash', input: { command: 'npm publish' } });
    expect(asked.map((ask) => ask.rule?.id)).toEqual(['no-publish']);
    expect(autos).toEqual([]);
    gate.close();
  });

  it("answers a call the person's harbor allow-once let through, naming the rule and their reason", async () => {
    const lifted = { rule: { id: 'no-publish', text: 'Publishing ships to every user.' }, reason: 'release day' };
    const { gate, asked, autos } = gateOn(new ChatGrants(), { liftedFor: (request) => (request.input['command'] === 'npm publish' ? lifted : null) });
    expect(await gate.ask({ toolName: 'Bash', input: { command: 'npm publish' } })).toMatchObject({ behavior: 'allow' });
    expect(autos).toEqual([expect.objectContaining({ why: 'allow-once', grantId: null, rule: lifted.rule, reason: 'release day', detail: 'npm publish' })]);
    void gate.ask({ toolName: 'Bash', input: { command: 'npm publish --tag next' } });
    expect(asked.map((ask) => ask.detail)).toEqual(['npm publish --tag next']);
    gate.close();
  });
});

/** One raw request to the server, as anything on this Mac could send it. */
function raw(url: string, options: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? 'POST', headers: options.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('the approval server', () => {
  const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });

  it('answers only a live run’s token, only on the loopback address, and never a page', async () => {
    const server = new ApprovalServer();
    await server.listen();
    const url = server.url ?? '';
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const open = server.open({ cwd, onAsk: () => undefined, onSettled: () => undefined });
    if (open === null) throw new Error('not open');
    const json = { 'Content-Type': 'application/json' };
    const auth = { ...json, Authorization: `Bearer ${open.gate.token}` };

    expect((await raw(url, { headers: json, body: initialize })).status).toBe(401);
    expect((await raw(url, { headers: { ...json, Authorization: `Bearer ${open.gate.token}x` }, body: initialize })).status).toBe(401);
    expect((await raw(url, { headers: { ...auth, Origin: 'https://evil.example' }, body: initialize })).status).toBe(403);
    expect((await raw(url.replace('127.0.0.1', 'localhost'), { headers: auth, body: initialize })).status).toBe(403);
    expect((await raw(url, { method: 'GET', headers: auth })).status).toBe(405);
    expect((await raw(url, { headers: auth, body: '{nope' })).status).toBe(400);
    expect((await raw(url, { headers: auth, body: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);

    const ok = await raw(url, { headers: auth, body: initialize });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
    const note = await raw(url, { headers: auth, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    expect(note.status).toBe(202);

    // The token dies with the run, and so does its config file.
    const config = JSON.parse(readFileSync(open.configPath, 'utf8')) as unknown;
    expect(config).toEqual({ mcpServers: { harbor_approvals: { type: 'http', url, headers: { Authorization: `Bearer ${open.gate.token}` } } } });
    expect(statSync(open.configPath).mode & 0o777).toBe(0o600);
    open.close();
    expect(existsSync(open.configPath)).toBe(false);
    expect((await raw(url, { headers: auth, body: initialize })).status).toBe(401);
    server.close();
  });

  it('is not ready, and opens no gate, before it listens', () => {
    const server = new ApprovalServer();
    expect(server.ready).toBe(false);
    expect(server.open({ cwd, onAsk: () => undefined, onSettled: () => undefined })).toBeNull();
  });
});

describe('a Claude Code run that asks', () => {
  it('gets the approval flags in ask and edits, and none in full', async () => {
    const server = new ApprovalServer();
    await server.listen();
    for (const mode of ['ask', 'edits', 'full'] as const) {
      const runs = new ThreadRuns({ env: env(), approvals: server });
      const seen = JSON.parse(texts(await send(runs, 'args', mode))[0] ?? '{}') as { argv: string[]; config: unknown };
      if (mode === 'full') {
        expect(seen.argv).not.toContain('--permission-prompt-tool');
        expect(seen.argv).not.toContain('--mcp-config');
        continue;
      }
      expect(seen.argv.slice(0, 5)).toEqual(['-p', '--mcp-config', expect.stringMatching(/mcp\.json$/), '--permission-prompt-tool', 'mcp__harbor_approvals__approve']);
      expect(seen.argv.slice(-2)).toEqual(['--input-format', 'stream-json']);
      // Harbor's own read and record tools run without a card.
      const allowed = seen.argv.indexOf('--allowedTools');
      expect(seen.argv[allowed + 1]?.split(',')).toEqual([...HARBOR_OWN_TOOLS]);
      expect(seen.config).toMatchObject({ mcpServers: { harbor_approvals: { type: 'http', url: server.url } } });
      // The config file goes with the agent: kept while it runs, so a turn it takes by
      // itself after the answer can still ask, and gone once it exits.
      await expect.poll(() => existsSync(seen.argv[2] ?? '')).toBe(false);
    }
    server.close();
  });

  it('shows a card, and carries on with the person’s yes', async () => {
    const server = new ApprovalServer();
    await server.listen();
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => 'run-1' });
    const events = await send(runs, 'ask: npm publish', 'ask', (event) => {
      if (event.kind === 'approval') runs.answerApproval({ runId: 'run-1', approvalId: event.approval.approvalId, decision: 'allow' });
    });
    expect(texts(events)[0]).toBe('tools: approve protocol: 2025-06-18');
    expect(asks(events)).toEqual([
      expect.objectContaining({ tool: 'Bash', action: 'run', detail: 'npm publish', note: 'Publish it', cwd }),
    ]);
    expect(JSON.parse(texts(events)[1] ?? '')).toEqual({ behavior: 'allow', updatedInput: { command: 'npm publish', description: 'Publish it' } });
    expect(events.find((event) => event.kind === 'approval-done')).toMatchObject({ kind: 'approval-done', decision: 'allow' });
    expect(events[events.length - 1]).toEqual({ runId: 'run-1', threadId: 's1', kind: 'done', ok: true });
    server.close();
  });

  it('names the Harbor rule that held the command, and no rule when the agent asks on its own', async () => {
    const server = new ApprovalServer();
    await server.listen();
    // The hook's stop log, in a scratch Harbor folder: a Hold on `npm publish` in this chat, just now.
    const harbor = join(root, 'harbor-held');
    mkdirSync(harbor, { recursive: true });
    const row = { at: new Date().toISOString(), sessionId: 's1', outcome: 'asked', mode: 'hold', via: 'command', subject: 'npm publish', ruleId: 'no-publish', rule: 'Publishing ships to every user.' };
    writeFileSync(join(harbor, 'guard-stops.jsonl'), `${JSON.stringify(row)}\n`);
    const runs = new ThreadRuns({ env: { ...env(), HARBOR_HOME: harbor }, approvals: server, newRunId: () => 'run-held' });
    const events = await send(runs, 'ask: npm publish | npm run lint', 'ask', (event) => {
      if (event.kind === 'approval') runs.answerApproval({ runId: 'run-held', approvalId: event.approval.approvalId, decision: 'allow' });
    });
    expect(asks(events).map((ask) => [ask.detail, ask.rule])).toEqual([
      ['npm publish', { id: 'no-publish', text: 'Publishing ships to every user.' }],
      ['npm run lint', null],
    ]);
    server.close();
  });

  it('tells the agent no, with the reason, and turns away answers for another run or a bad shape', async () => {
    const server = new ApprovalServer();
    await server.listen();
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => 'run-1' });
    const events = await send(runs, 'ask: rm -rf /', 'edits', (event) => {
      if (event.kind !== 'approval') return;
      const approvalId = event.approval.approvalId;
      expect(runs.answerApproval({ runId: 'run-2', approvalId, decision: 'allow' })).toEqual({ ok: false });
      expect(runs.answerApproval({ runId: 'run-1', approvalId, decision: 'yes' })).toEqual({ ok: false });
      expect(runs.answerApproval({ runId: 'run-1', approvalId, decision: 'deny', reason: 7 })).toEqual({ ok: false });
      expect(runs.answerApproval(null)).toEqual({ ok: false });
      expect(runs.answerApproval({ runId: 'run-1', approvalId, decision: 'deny', reason: 'Not on my machine' })).toEqual({ ok: true });
    });
    expect(JSON.parse(texts(events)[1] ?? '')).toEqual({ behavior: 'deny', message: `${DENIED_BY_PERSON} Their reason: Not on my machine` });
    server.close();
  });

  it('asks once for a command the person allowed for this chat', async () => {
    const server = new ApprovalServer();
    await server.listen();
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => 'run-1' });
    const events = await send(runs, 'ask: npm test | npm test | npm publish', 'ask', (event) => {
      if (event.kind !== 'approval') return;
      const decision = event.approval.detail === 'npm test' ? 'allow-always' : 'deny';
      runs.answerApproval({ runId: 'run-1', approvalId: event.approval.approvalId, decision });
    });
    expect(asks(events).map((ask) => ask.detail)).toEqual(['npm test', 'npm publish']);
    expect(texts(events).slice(1).map((line) => (JSON.parse(line) as { behavior: string }).behavior)).toEqual(['allow', 'allow', 'deny']);
    server.close();
  });

  it("answers in the chat's next run what the person allowed for this chat, counts it, and asks again once it is forgotten", async () => {
    const server = new ApprovalServer();
    await server.listen();
    const log = join(root, 'auto-log', 'auto-answers.jsonl');
    let n = 0;
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => `run-${++n}`, autoAnswerLog: log });
    await send(runs, 'ask: npm test', 'ask', (event) => {
      if (event.kind === 'approval') runs.answerApproval({ runId: 'run-1', approvalId: event.approval.approvalId, decision: 'allow-always' });
    });
    expect(runs.autoAnswers('s1')).toBe(0);
    await runs.waitForExit('s1');

    const next = await send(runs, 'ask: npm test | npm test', 'ask');
    expect(asks(next)).toEqual([]);
    const autos = next.flatMap((event) => (event.kind === 'approval-auto' ? [event.auto] : []));
    expect(autos.map((auto) => [auto.detail, auto.why, auto.count])).toEqual([
      ['npm test', 'chat', 1],
      ['npm test', 'chat', 2],
    ]);
    expect(texts(next).slice(1).map((line) => (JSON.parse(line) as { behavior: string }).behavior)).toEqual(['allow', 'allow']);
    expect(runs.autoAnswers('s1')).toBe(2);
    expect(runs.autoAnswers('other')).toBe(0);
    // Kept on this machine for the meter: no command text in the file.
    const rows = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toEqual([
      { at: expect.any(String), sessionId: 's1', tool: 'Bash', why: 'chat', ruleId: null },
      { at: expect.any(String), sessionId: 's1', tool: 'Bash', why: 'chat', ruleId: null },
    ]);
    expect(readFileSync(log, 'utf8')).not.toContain('npm test');

    const grantId = autos[0]?.grantId ?? '';
    await runs.waitForExit('s1');
    expect(runs.forgetGrant({ threadId: 'other', grantId })).toEqual({ ok: false });
    expect(runs.forgetGrant({ threadId: 's1', grantId: 7 })).toEqual({ ok: false });
    expect(runs.forgetGrant({ threadId: 's1', grantId })).toEqual({ ok: true });
    const after = await send(runs, 'ask: npm test', 'ask', (event) => {
      if (event.kind === 'approval') runs.answerApproval({ runId: 'run-3', approvalId: event.approval.approvalId, decision: 'deny' });
    });
    expect(asks(after).map((ask) => ask.detail)).toEqual(['npm test']);
    server.close();
  });

  it('answers a command that only reads itself, in ask and edits mode, and keeps it in the log as read-only', async () => {
    const server = new ApprovalServer();
    await server.listen();
    const log = join(root, 'auto-log-read', 'auto-answers.jsonl');
    let n = 0;
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => `run-r${++n}`, autoAnswerLog: log });
    const read = 'cd /Users/x/harbor-release && git rev-parse --short HEAD|head -50 && ls packages';
    for (const mode of ['ask', 'edits'] as const) {
      const events = await send(runs, `ask: ${read} | npm publish`, mode, (event) => {
        if (event.kind === 'approval') runs.answerApproval({ runId: `run-r${n}`, approvalId: event.approval.approvalId, decision: 'deny' });
      });
      // The read went through with no card; the publish still asked.
      expect(asks(events).map((ask) => ask.detail)).toEqual(['npm publish']);
      expect(events.flatMap((event) => (event.kind === 'approval-auto' ? [event.auto] : []))).toEqual([
        expect.objectContaining({ tool: 'Bash', action: 'run', detail: read, why: 'read-only', grantId: null, rule: null, reason: null }),
      ]);
      expect(texts(events).slice(1).map((line) => (JSON.parse(line) as { behavior: string }).behavior)).toEqual(['allow', 'deny']);
      await runs.waitForExit('s1');
    }
    expect(runs.autoAnswers('s1')).toBe(2);
    const rows = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toEqual([
      { at: expect.any(String), sessionId: 's1', tool: 'Bash', why: 'read-only', ruleId: null },
      { at: expect.any(String), sessionId: 's1', tool: 'Bash', why: 'read-only', ruleId: null },
    ]);
    expect(readFileSync(log, 'utf8')).not.toContain('git status');
    server.close();
  });

  it("answers a command the person's harbor allow-once let through, from the stop log", async () => {
    const server = new ApprovalServer();
    await server.listen();
    const harbor = join(root, 'harbor-lifted');
    mkdirSync(harbor, { recursive: true });
    const lifted = { at: new Date().toISOString(), sessionId: 's1', outcome: 'lifted', mode: 'block', via: 'command', subject: 'npm publish', ruleId: 'no-publish', rule: 'Publishing ships to every user.', reason: 'release day' };
    writeFileSync(join(harbor, 'guard-stops.jsonl'), `${JSON.stringify(lifted)}\n`);
    const runs = new ThreadRuns({ env: { ...env(), HARBOR_HOME: harbor }, approvals: server, newRunId: () => 'run-lift' });
    // One grant answers one ask: the second `npm publish` gets a card.
    const events = await send(runs, 'ask: npm publish | npm publish', 'ask', (event) => {
      if (event.kind === 'approval') runs.answerApproval({ runId: 'run-lift', approvalId: event.approval.approvalId, decision: 'deny' });
    });
    expect(events.flatMap((event) => (event.kind === 'approval-auto' ? [event.auto] : []))).toEqual([
      expect.objectContaining({ why: 'allow-once', detail: 'npm publish', rule: { id: 'no-publish', text: 'Publishing ships to every user.' }, reason: 'release day', grantId: null, count: 1 }),
    ]);
    expect(asks(events)).toHaveLength(1);
    server.close();
  });

  it('says no on its own when nobody answers in time', async () => {
    const server = new ApprovalServer({ timeoutMs: 40 });
    await server.listen();
    const runs = new ThreadRuns({ env: env(), approvals: server });
    const events = await send(runs, 'ask: git push', 'ask');
    expect(JSON.parse(texts(events)[1] ?? '')).toEqual({ behavior: 'deny', message: DENIED_TIMEOUT });
    expect(events.find((event) => event.kind === 'approval-done')).toMatchObject({ decision: 'deny' });
    server.close();
  });

  it('shows the card of a turn the agent takes by itself after its answer ended, and carries on with the yes', async () => {
    const server = new ApprovalServer();
    await server.listen();
    let n = 0;
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => `run-${++n}` });
    const events: ThreadRunEvent[] = [];
    const reply = runs.send({ id: 's1', vendor: 'claude', cwd, text: 'later: gh pr merge 300', mode: 'ask', newChat: false, model: null }, (event) => {
      events.push(event);
      if (event.kind === 'approval') runs.answerApproval({ runId: event.runId, approvalId: event.approval.approvalId, decision: 'allow' });
    });
    if (!reply.ok) throw new Error(reply.error);
    // Before the fix the gate closed with the answer: the ask was refused and no card showed.
    await expect.poll(() => events.filter((event) => event.kind === 'done')).toHaveLength(2);
    expect(asks(events)).toEqual([expect.objectContaining({ tool: 'Bash', detail: 'gh pr merge 300' })]);
    const card = events.find((event) => event.kind === 'approval');
    expect(card?.runId).toBe('run-2');
    expect(JSON.parse(texts(events).at(-1) ?? '')).toMatchObject({ behavior: 'allow' });
    expect(events.filter((event) => event.kind === 'done').map((event) => event.runId)).toEqual(['run-1', 'run-2']);
    server.close();
  });

  it('stopping the run closes its cards: no answer is taken after', async () => {
    const server = new ApprovalServer();
    await server.listen();
    const runs = new ThreadRuns({ env: env(), approvals: server, newRunId: () => 'run-1', killGraceMs: 50 });
    let approvalId = '';
    const events = await send(runs, 'ask: sleep 100', 'ask', (event) => {
      if (event.kind !== 'approval') return;
      approvalId = event.approval.approvalId;
      runs.stop('s1');
    });
    expect(events[events.length - 1]).toMatchObject({ kind: 'done', ok: false, error: 'Stopped.' });
    expect(runs.answerApproval({ runId: 'run-1', approvalId, decision: 'allow' })).toEqual({ ok: false });
    server.close();
  });
});

describe('the approval flags and channel', () => {
  it('go right after -p, so the words stay last', () => {
    expect(withApprovalFlags(['-p', '--resume', 's1', '--', 'hi'], ['--mcp-config', 'f'])).toEqual(['-p', '--mcp-config', 'f', '--resume', 's1', '--', 'hi']);
    expect(withApprovalFlags(['-p', '--', 'hi'], [])).toEqual(['-p', '--', 'hi']);
  });

  it('answers on harbor:thread-approve, which main answers', () => {
    expect(CHANNELS.threadApprove).toBe('harbor:thread-approve');
    expect(mainCapabilities()).toContain('threadApprove');
  });

  it('forgets a grant on harbor:thread-forget-grant, which main answers', () => {
    expect(CHANNELS.threadForgetGrant).toBe('harbor:thread-forget-grant');
    expect(mainCapabilities()).toContain('threadForgetGrant');
  });
});
