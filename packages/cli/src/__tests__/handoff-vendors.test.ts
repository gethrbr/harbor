import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CONTEXT_HOOK = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));
const CAPTURE_HOOK = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/shop';
const START = '=== HARBOR HANDOFF ===';
const END = '=== END HANDOFF ===';
const NOTE = ['Goal: Make checkout retry on 502', '', '## Done', '- retry.ts written', '', '## Next', '1. run `npm test -- retry`'].join('\n');
const REPLY = `Here is the handoff.\n\n${START}\n${NOTE}\n${END}\n\nSaved.`;

/**
 * The stub keeps saved handoffs in memory, answers the list and the pick like the server, and
 * logs every handoff call. Anything else gets `{}`.
 */
const STUB = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
const saved = [];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname.endsWith('/context/handoffs') && req.method === 'POST') {
      const parsed = JSON.parse(body);
      appendFileSync(log, JSON.stringify({ call: 'save', auth: req.headers.authorization, body: parsed }) + '\\n');
      const row = { id: 'h_' + (saved.length + 1), goal: parsed.goal, branch: parsed.branch, vendor: parsed.vendor, headSha: parsed.headSha, note: parsed.note, gitState: parsed.gitState, sessionId: parsed.sessionId, createdAt: new Date().toISOString(), pickedAt: null, from: 'you', to: null };
      saved.push(row);
      return send(200, { success: true, handoff: row, recipient: null });
    }
    if (url.pathname.endsWith('/context/handoffs') && req.method === 'GET') {
      appendFileSync(log, JSON.stringify({ call: 'list', query: Object.fromEntries(url.searchParams) }) + '\\n');
      const sid = url.searchParams.get('sessionId');
      return send(200, { success: true, handoffs: saved.filter((h) => !h.pickedAt && h.sessionId !== sid) });
    }
    const pick = url.pathname.match(/\\/context\\/handoffs\\/([^/]+)\\/pick$/);
    if (pick) {
      const row = saved.find((h) => h.id === pick[1]);
      appendFileSync(log, JSON.stringify({ call: 'pick', id: pick[1], body: JSON.parse(body || '{}') }) + '\\n');
      if (!row) return send(404, { success: false });
      row.pickedAt = row.pickedAt ?? new Date().toISOString();
      return send(200, { success: true, handoff: row });
    }
    send(200, {});
  });
}).listen(0, '127.0.0.1', function () { process.stdout.write('PORT ' + this.address().port + '\\n'); });
`;

let home: string;
let repo: string;
let harborDir: string;
let copilotHome: string;
let server: ChildProcess;
let apiBase: string;
let log: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-handoff-vendors-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-handoff-vendors-repo-'));
  harborDir = join(home, '.harbor');
  copilotHome = join(home, '.copilot');
  log = join(home, 'calls.jsonl');
  writeFileSync(log, '');
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  };
  git('init', '-q', '-b', 'fix/retry');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', ORIGIN);
  writeFileSync(join(repo, 'retry.ts'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  writeFileSync(join(repo, 'retry.ts'), 'two\n');

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB, log], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;

  // Each agent's own credential file, each with its own token, so the log shows whose was used.
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer cursor-token' } } } }));
  mkdirSync(copilotHome, { recursive: true });
  writeFileSync(join(copilotHome, 'mcp-config.json'), JSON.stringify({ mcpServers: { harbor: { type: 'http', url: `${apiBase}/mcp`, tools: ['*'], headers: { Authorization: 'Bearer copilot-token' } } } }));
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN] }));
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

interface Vendor {
  readonly name: 'cursor' | 'copilot' | 'vscode';
  /** What the vendor sends on a prompt. */
  prompt(sessionId: string, prompt: string): Record<string, unknown>;
  /** What it sends when the turn ends, with the reply already in its transcript. */
  stop(sessionId: string, reply: string): Record<string, unknown>;
  /** Where the vendor puts this hook's context in its answer. */
  contextOf(answer: Record<string, unknown>): string;
  readonly env: Record<string, string>;
  readonly label: string;
  readonly token: string;
}

function jsonl(path: string, rows: unknown[]): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return path;
}

const CURSOR: Vendor = {
  name: 'cursor',
  label: 'cursor',
  token: 'Bearer cursor-token',
  env: {},
  prompt: (sessionId, prompt) => ({
    conversation_id: sessionId,
    generation_id: `${sessionId}-g`,
    session_id: sessionId,
    hook_event_name: 'beforeSubmitPrompt',
    cursor_version: '2026.04.16-2d20146',
    workspace_roots: [repo],
    prompt,
    transcript_path: join(home, '.cursor', 'projects', 'p', 'agent-transcripts', sessionId, `${sessionId}.jsonl`),
  }),
  stop: (sessionId, reply) => {
    const path = jsonl(join(home, '.cursor', 'projects', 'p', 'agent-transcripts', sessionId, `${sessionId}.jsonl`), [
      { role: 'user', message: { content: [{ type: 'text', text: 'handoff' }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: reply }] } },
    ]);
    return {
      conversation_id: sessionId,
      generation_id: `${sessionId}-g`,
      session_id: sessionId,
      hook_event_name: 'stop',
      status: 'completed',
      cursor_version: '2026.04.16-2d20146',
      workspace_roots: [repo],
      transcript_path: path,
    };
  },
  // Cursor's contract: a TOP-LEVEL snake_case `additional_context`.
  contextOf: (answer) => String(answer.additional_context ?? ''),
};

const COPILOT: Vendor = {
  name: 'copilot',
  label: 'copilot',
  token: 'Bearer copilot-token',
  env: { HARBOR_HOST_AGENT: 'copilot' },
  prompt: (sessionId, prompt) => ({
    hook_event_name: 'UserPromptSubmit',
    session_id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: repo,
    prompt,
  }),
  stop: (sessionId, reply) => {
    const path = jsonl(join(copilotHome, 'session-state', sessionId, 'events.jsonl'), [
      { type: 'user.message', data: { content: 'handoff' }, timestamp: new Date().toISOString() },
      { type: 'assistant.message', data: { messageId: 'm1', content: reply, toolRequests: [] }, timestamp: new Date().toISOString() },
    ]);
    return { hook_event_name: 'Stop', session_id: sessionId, timestamp: new Date().toISOString(), cwd: repo, transcript_path: path, stop_reason: 'end_turn', stop_hook_active: false };
  },
  // Copilot CLI reads a TOP-LEVEL `additionalContext`.
  contextOf: (answer) => String(answer.additionalContext ?? ''),
};

const VSCODE: Vendor = {
  name: 'vscode',
  label: 'copilot',
  token: 'Bearer copilot-token',
  env: { HARBOR_HOST_AGENT: 'copilot' },
  prompt: (sessionId, prompt) => ({
    timestamp: new Date().toISOString(),
    hook_event_name: 'UserPromptSubmit',
    session_id: sessionId,
    transcript_path: join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'abc', 'GitHub.copilot-chat', 'transcripts', `${sessionId}.jsonl`),
    prompt,
    cwd: repo,
  }),
  stop: (sessionId, reply) => {
    const path = jsonl(join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'abc', 'GitHub.copilot-chat', 'transcripts', `${sessionId}.jsonl`), [
      { type: 'user.message', data: { content: 'handoff' }, timestamp: new Date().toISOString() },
      { type: 'assistant.message', data: { messageId: 'm1', content: reply, toolRequests: [] }, timestamp: new Date().toISOString() },
    ]);
    return { timestamp: new Date().toISOString(), hook_event_name: 'Stop', session_id: sessionId, transcript_path: path, stop_hook_active: false, cwd: repo };
  },
  // VS Code reads only the nested one, so Copilot answers carry both.
  contextOf: (answer) => String((answer.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? ''),
};

function run(hook: string, vendor: Vendor, payload: Record<string, unknown>): Record<string, unknown> {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: repo,
    timeout: 20_000,
    env: {
      ...process.env,
      HOME: home,
      HARBOR_HOME: harborDir,
      COPILOT_HOME: copilotHome,
      CODEX_HOME: join(home, '.codex'),
      HARBOR_HOST_AGENT: '',
      DEVIN_PROJECT_DIR: '',
      ...vendor.env,
    },
  });
  expect(result.status).toBe(0);
  const out = (result.stdout ?? '').trim();
  return out === '' ? {} : (JSON.parse(out) as Record<string, unknown>);
}

function calls(kind: string): Array<Record<string, unknown>> {
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.call === kind);
}

describe.each([CURSOR, COPILOT, VSCODE])('$name', (vendor) => {
  it('"handoff" asks the agent for the note, and the Stop saves it with git as the hook read it', () => {
    // First prompt of the session: nothing waits yet.
    run(CONTEXT_HOOK, vendor, vendor.prompt('s-a', 'what does retry.ts do?'));
    const asked = run(CONTEXT_HOOK, vendor, vendor.prompt('s-a', 'handoff'));
    const context = vendor.contextOf(asked);
    expect(context).toContain('<handoff_request>');
    expect(context).toContain('1 uncommitted: retry.ts');

    run(CAPTURE_HOOK, vendor, vendor.stop('s-a', REPLY));
    const [save] = calls('save');
    expect(save).toBeDefined();
    expect(save.auth).toBe(vendor.token);
    expect(save.body).toMatchObject({
      originUrl: ORIGIN,
      branch: 'fix/retry',
      vendor: vendor.label,
      sessionId: 's-a',
      goal: 'Make checkout retry on 502',
      gitState: { dirty: ['retry.ts'], unpushed: null },
    });
    expect((save.body as { note: string }).note).toContain('run `npm test -- retry`');
  });

  it('a new session hears of it on its first prompt, and "handoff pick" loads it', () => {
    run(CONTEXT_HOOK, vendor, vendor.prompt('s-a', 'start'));
    run(CONTEXT_HOOK, vendor, vendor.prompt('s-a', 'handoff'));
    run(CAPTURE_HOOK, vendor, vendor.stop('s-a', REPLY));

    const first = vendor.contextOf(run(CONTEXT_HOOK, vendor, vendor.prompt('s-b', 'hello')));
    expect(first).toContain('<handoff_waiting>');
    expect(first).toContain('"Make checkout retry on 502"');

    const picked = vendor.contextOf(run(CONTEXT_HOOK, vendor, vendor.prompt('s-b', 'handoff pick')));
    expect(picked).toContain('<handoff_note>');
    expect(picked).toContain('run `npm test -- retry`');
    expect(calls('pick')).toEqual([{ call: 'pick', id: 'h_1', body: { vendor: vendor.label } }]);
  });
});

it('saved in Cursor, picked in Copilot: the note crosses agents', () => {
  run(CONTEXT_HOOK, CURSOR, CURSOR.prompt('cur-1', 'start'));
  run(CONTEXT_HOOK, CURSOR, CURSOR.prompt('cur-1', 'handoff'));
  run(CAPTURE_HOOK, CURSOR, CURSOR.stop('cur-1', REPLY));
  run(CONTEXT_HOOK, COPILOT, COPILOT.prompt('cop-1', 'hi'));
  const picked = COPILOT.contextOf(run(CONTEXT_HOOK, COPILOT, COPILOT.prompt('cop-1', 'handoff pick')));
  expect(picked).toContain('saved');
  expect(picked).toContain('from Cursor on fix/retry');
  expect(picked).toContain('Make checkout retry on 502');
});

it('a Copilot subagent stopping never saves its parent’s handoff', () => {
  run(CONTEXT_HOOK, COPILOT, COPILOT.prompt('parent', 'start'));
  run(CONTEXT_HOOK, COPILOT, COPILOT.prompt('parent', 'handoff'));
  const stop = { ...COPILOT.stop('parent', REPLY), agent_id: 'sub-1', agent_type: 'explore', parent_agent_id: 'parent' };
  run(CAPTURE_HOOK, COPILOT, stop);
  expect(calls('save')).toEqual([]);
  // The parent's own Stop still saves it.
  run(CAPTURE_HOOK, COPILOT, COPILOT.stop('parent', REPLY));
  expect(calls('save')).toHaveLength(1);
});
