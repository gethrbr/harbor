import { execFileSync, spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets';
const EVENTS_PATH = '/v1/context/agent/sessions/events';

/** Every host is given 5 s for this hook (`HOOK_TOOLCONTEXT_TIMEOUT_S`); this is the margin it must keep. */
const HOST_LIMIT_MS = 5000;

let home: string;
let harborDir: string;
let repo: string;
let server: Server;
let apiBase: string;
/** `true`: the post 401s and the refresh behind it never answers. `false`: a quick 200. */
let stall: boolean;

const drain = (req: IncomingMessage): Promise<void> =>
  new Promise((done) => {
    req.on('data', () => {});
    req.on('end', () => done());
  });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-deadline-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-deadline-repo-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  stall = true;
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = createServer((req, res) => {
    void drain(req).then(() => {
      if (!stall) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { id: 'row_1', state: 'live' } }));
        return;
      }
      if (req.url === EVENTS_PATH) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{}');
      }
      // Anything else (the runner-token refresh, the mint) is accepted and never answered.
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  // Signed in, so a 401 runs the whole heal; a bearer, so the post is made at all.
  writeFileSync(
    join(harborDir, 'auth.json'),
    JSON.stringify({ runnerToken: 'runner', workspaceId: 'ws_1', apiUrl: apiBase })
  );
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer mcp' } } } })
  );
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN], toolGuard: true }));
  writeFileSync(join(harborDir, 'origins-refreshed-at'), '', 'utf8');
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
  writeFileSync(
    join(harborDir, 'guardrails.json'),
    JSON.stringify({
      rules: [
        {
          id: 'vercel-prod',
          program: 'vercel',
          flags: ['--prod'],
          mode: 'block',
          why: 'Production deploys go through CI.',
          remedy: { run: 'git push', does: 'CI deploys it.' },
        },
      ],
    })
  );
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

interface Run {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly ms: number;
}

/** One PreToolUse call, timed from spawn to exit, as a host times it. */
function preToolUse(toolName: string, toolInput: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Run> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, [TOOL_HOOK], {
      env: { PATH: process.env.PATH ?? '', HOME: home, HARBOR_HOME: harborDir },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (code) => done({ stdout, stderr, code, ms: Date.now() - started }));
    child.stdin.end(
      JSON.stringify({
        session_id: 's-deadline',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_input: toolInput,
        ...extra,
      })
    );
  });
}

const LATE_LINE = "Harbor's guardrail check on this tool call did not finish within 4 s";

describe('#107: the tool hook finishes before its host stops waiting', () => {
  it('keeps a refusal it already made, and cuts the slow post after it short', async () => {
    const run = await preToolUse('Bash', { command: 'vercel --prod' });

    expect(run.ms).toBeLessThan(HOST_LIMIT_MS - 200);
    expect(run.code).toBe(0);
    const inner = (JSON.parse(run.stdout) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput;
    expect(inner.permissionDecision).toBe('deny');
    expect(inner.permissionDecisionReason).toContain('Production deploys go through CI.');
    // The refusal says what happened; nothing was skipped, so there is nothing more to say.
    expect(run.stderr).toBe('');
  }, 20_000);

  it('lets the call go ahead, and says so on stderr, when no decision was made in time', async () => {
    // Door 3 by click: a save the person picked posts its fingerprint BEFORE the MCP
    // arm decides, so this is the one PreToolUse path that waits on the network first.
    const ask = 'Should I save that to Harbor?';
    const transcript = join(home, 's-deadline.jsonl');
    writeFileSync(
      transcript,
      [
        { type: 'user', message: { role: 'user', content: 'fyi staging is wiped every sunday ask me if that is a rule' } },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: ask }] } }],
          },
        },
        {
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'answered' }] },
          toolUseResult: { questions: [{ question: ask }], answers: { [ask]: 'Save as a fact (Recommended)' } },
        },
      ]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join('')
    );
    const run = await preToolUse(
      'mcp__harbor__harbor_record_learning',
      { kind: 'FACT', content: 'Staging is wiped every Sunday.', statedBy: 'fyi staging is wiped every sunday' },
      { transcript_path: transcript }
    );

    expect(run.ms).toBeLessThan(HOST_LIMIT_MS - 200);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain(LATE_LINE);
  }, 20_000);

  it('says nothing on stderr when the backend answers in time', async () => {
    stall = false;
    const run = await preToolUse('Bash', { command: 'vercel --prod' });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stderr).toBe('');
  }, 20_000);
});
