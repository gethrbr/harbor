// The prompt hook sends "where you left off" on a chat's first prompt: the person's last chats
// in the repo from this machine's snapshots, and the rules the server says went live since
// (`leftOffSince` out, `learned` back). Not on a later prompt, and not when Harbor Code
// started the agent with `HARBOR_LEFT_OFF=0` ("Don't carry this").
//
// Runs the real built `.mjs` in a real `node`, in a scratch HOME, against a stub backend that
// records every request (as `correction-report.test.ts` does).

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body: body ? JSON.parse(body) : null }) + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('/context/agent/sessions/events')) {
      const parsed = body ? JSON.parse(body) : {};
      res.end(JSON.stringify({ success: true, data: { id: 'row', state: 'live', ...(parsed.leftOffSince ? { learned: [{ rule: 'The phone app waits until after launch.', author: 'Roe', at: new Date().toISOString() }] } : {}) } }));
      return;
    }
    res.end('{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let requestLog: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-left-off-hook-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-left-off-hook-repo-'));
  harborDir = join(home, '.harbor');
  requestLog = join(home, 'requests.jsonl');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, requestLog], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  const apiBase = `http://127.0.0.1:${port}/v1`;
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ mcpServers: { harbor: { type: 'http', url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer test-token' } } } })
  );
  mkdirSync(join(harborDir, 'handoff'), { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN] }));
  const at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  writeFileSync(
    join(harborDir, 'handoff', 'snap-claude-earlier.json'),
    JSON.stringify({
      v: 1,
      vendor: 'claude',
      sessionId: 'earlier',
      originUrl: ORIGIN,
      title: 'build the agent switch',
      prompts: [{ at, text: 'build the agent switch' }],
      lastReply: 'Built it. Tests pass, not tried in the app yet.',
      at,
    })
  );
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function prompt(sessionId: string, text: string, env: Record<string, string> = {}): string {
  const run = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({ session_id: sessionId, hook_event_name: 'UserPromptSubmit', cwd: repo, prompt: text }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, ...env },
  });
  return run.stdout ?? '';
}

function contextOf(stdout: string): string {
  if (stdout.trim() === '') return '';
  const payload = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return payload.hookSpecificOutput?.additionalContext ?? '';
}

function sessionEvents(): Array<Record<string, unknown>> {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { url: string; body: Record<string, unknown> })
    .filter((entry) => entry.url.endsWith('/context/agent/sessions/events'))
    .map((entry) => entry.body);
}

describe('where you left off, from the prompt hook', () => {
  it("briefs a new chat's first prompt with the last chat and the rules learned since", () => {
    const context = contextOf(prompt('new-chat', 'what next?'));

    expect(context).toContain('<left_off>');
    expect(context).toContain('Claude Code: "Build the agent switch". Its last reply began: Built it. Tests pass, not tried in the app yet.');
    expect(context).toContain('- "The phone app waits until after launch."');
    expect(sessionEvents()[0]?.['leftOffSince']).toEqual(expect.any(String));
  });

  it('says it once: a later prompt in the same chat is not briefed again', () => {
    prompt('new-chat', 'what next?');
    expect(contextOf(prompt('new-chat', 'and then?'))).not.toContain('<left_off>');
  });

  it('is left out when the app said "Don\'t carry this"', () => {
    const context = contextOf(prompt('new-chat', 'what next?', { HARBOR_LEFT_OFF: '0' }));
    expect(context).not.toContain('<left_off>');
    expect(sessionEvents()[0]?.['leftOffSince']).toBeUndefined();
  });
});
