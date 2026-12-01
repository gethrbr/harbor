import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const hookPath = (name: string): string =>
  fileURLToPath(new URL(`../../hooks/${name}`, import.meta.url));
const CONTEXT = hookPath('session-context.mjs');
const REPORT = hookPath('session-report.mjs');

const ORIGIN = 'https://github.com/acme/repo';
const SESSION = 'parent-session-1';
const FULL =
  '<knowledge_graph>\n## Always-on rules\n- [#1][conv] always update the plan docs\n' +
  '## Relevant Conventions\n- [#2][conv] write migrations by hand\n</knowledge_graph>';
const DELTA = '<knowledge_graph>\n- [#3][gotcha] the e2e DB is db push managed\n</knowledge_graph>';

const CLAUDE_PAYLOAD = {
  session_id: 'replaced',
  transcript_path: '/Users/dev/.claude/projects/tmp-probe-claude/351dd075.jsonl',
  cwd: 'replaced',
  prompt_id: 'd94af37e-d11f-46e8-8930-6ad3d902bcdc',
  agent_id: 'ab6d0783752c3ff66',
  agent_type: 'general-purpose',
  hook_event_name: 'SubagentStart',
};

const CODEX_PAYLOAD = {
  session_id: 'replaced',
  turn_id: '01a10847-5217-7cd2-b099-a103fbb3eebf',
  transcript_path: '/Users/dev/.codex/sessions/2026/10/04/rollout-01a10847-520b.jsonl',
  cwd: 'replaced',
  hook_event_name: 'SubagentStart',
  model: 'gpt-5.6-terra',
  permission_mode: 'bypassPermissions',
  agent_id: '01a10847-520b-7c92-b13c-7782074097cf',
  agent_type: 'default',
};

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const log = process.argv[1];
const block = process.argv[2];
const reportStatus = process.argv[3];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body }) + '\\n');
    if (req.url.endsWith('/context/session-bundle')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ block }));
      return;
    }
    if (req.url.endsWith('/context/session-report') && existsSync(reportStatus)) {
      res.writeHead(Number(readFileSync(reportStatus, 'utf8').trim()));
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"success":true}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

let home: string;
let repo: string;
let harborDir: string;
let sessionsDir: string;
let server: ChildProcess;
let callLog: string;
let reportStatus: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-subagent-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-subagent-repo-'));
  harborDir = join(home, '.harbor');
  sessionsDir = join(harborDir, 'cli-sessions');
  callLog = join(repo, 'calls.jsonl');
  reportStatus = join(repo, 'report-status');
  writeFileSync(callLog, '', 'utf8');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, callLog, FULL, reportStatus],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });

  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeSynced({ apiBase: `http://127.0.0.1:${port}/v1`, origins: [ORIGIN] });
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function writeSynced(config: Record<string, unknown>): void {
  const path = join(harborDir, 'synced-origins.json');
  const existing = existsSync(path)
    ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
    : {};
  writeFileSync(path, JSON.stringify({ ...existing, ...config }));
}

function run(script: string, payload: Record<string, unknown>): string {
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout ?? '';
}

const subagentStart = (recorded: Record<string, unknown>): string =>
  run(CONTEXT, { ...recorded, session_id: SESSION, cwd: repo });

/** Plant what the parent was given, as `session-context.mjs` keeps it. */
function plantKept(kept: { full: string | null; deltas: string[] }): void {
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `${SESSION}.bundle`), JSON.stringify(kept));
}

const injected = (stdout: string): { event?: string; context?: string } => {
  if (stdout.trim() === '') return {};
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
  };
  return {
    event: parsed.hookSpecificOutput?.hookEventName,
    context: parsed.hookSpecificOutput?.additionalContext,
  };
};

function queued(): Array<{ agentId: string; ordinals: number[]; chars?: number }> {
  const path = join(sessionsDir, `${SESSION}.subagents.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { agentId: string; ordinals: number[]; chars?: number });
}

function calls(): Array<{ url: string; body: Record<string, unknown> }> {
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const row = JSON.parse(l) as { url: string; body: string };
      return { url: row.url, body: JSON.parse(row.body || '{}') as Record<string, unknown> };
    });
}

describe('SubagentStart hands the subagent what its parent was given', () => {
  it.each([
    ['Claude Code', CLAUDE_PAYLOAD],
    ['Codex', CODEX_PAYLOAD],
  ])('on %s: the full block and the delta, in SubagentStart output', (_host, recorded) => {
    plantKept({ full: FULL, deltas: [DELTA] });

    const out = injected(subagentStart(recorded));

    expect(out.event).toBe('SubagentStart');
    expect(out.context).toContain('<prior_knowledge>');
    expect(out.context).toContain('always update the plan docs');
    expect(out.context).toContain('the e2e DB is db push managed');
    // The always-on rules ride the full block, so it comes first.
    expect(out.context!.indexOf('[#1]')).toBeLessThan(out.context!.indexOf('[#3]'));
    // No request at subagent start: the subagent is waiting on this hook.
    expect(calls()).toEqual([]);
    // Queued for the parent's next report, by the subagent's own id.
    expect(queued()).toEqual([
      { agentId: recorded.agent_id, ordinals: [1, 2, 3], chars: out.context!.length },
    ]);
  });

  it('touches nothing of the parent: no marker is written for its session', () => {
    plantKept({ full: FULL, deltas: [] });
    subagentStart(CLAUDE_PAYLOAD);
    expect(existsSync(join(sessionsDir, `${SESSION}.json`))).toBe(false);
  });

  it('says nothing, and asks nothing, when the parent was given nothing', () => {
    expect(subagentStart(CLAUDE_PAYLOAD)).toBe('');
    expect(calls()).toEqual([]);
    expect(queued()).toEqual([]);
  });

  it('says nothing on Cursor, whose subagentStart has no field for context', () => {
    plantKept({ full: FULL, deltas: [] });
    const out = run(CONTEXT, {
      ...CLAUDE_PAYLOAD,
      session_id: SESSION,
      cwd: repo,
      cursor_version: '2026.04.16-2d20146',
    });
    expect(out).toBe('');
    expect(queued()).toEqual([]);
  });

  it('says nothing in a repo switched off with harbor off', () => {
    plantKept({ full: FULL, deltas: [] });
    writeSynced({ pause: { repos: { [ORIGIN]: 'off' } } });
    expect(subagentStart(CLAUDE_PAYLOAD)).toBe('');
  });

  it('says nothing in a repo that is not on the allowlist, and does not ask the server', () => {
    plantKept({ full: FULL, deltas: [] });
    writeSynced({ origins: ['https://github.com/acme/other'] });
    expect(subagentStart(CLAUDE_PAYLOAD)).toBe('');
    expect(calls()).toEqual([]);
  });

  it('cuts an oversized full block at a line and closes its fence, and drops a delta that no longer fits', () => {
    const lines = Array.from(
      { length: 200 },
      (_, i) => `- [#${i + 1}][conv] rule number ${i + 1} says something long enough to count`
    );
    plantKept({
      full: `<knowledge_graph>\n${lines.join('\n')}\n</knowledge_graph>`,
      deltas: [DELTA],
    });

    const { context } = injected(subagentStart(CLAUDE_PAYLOAD));

    expect(context!.length).toBeLessThanOrEqual(6000);
    expect(context).toContain('[#1]');
    expect(context).not.toContain('[#200]');
    expect(context).toMatch(/<\/knowledge_graph>\n<\/prior_knowledge>$/);
    expect(context).not.toContain('db push managed');
  });
});

describe('the parent keeps what it was given, for its subagents', () => {
  it('turn 1 keeps the full block, and a subagent started after it is handed it', () => {
    run(CONTEXT, {
      session_id: SESSION,
      cwd: repo,
      prompt: 'how do we write migrations here',
      transcript_path: join(repo, 'transcript.jsonl'),
    });
    const kept = JSON.parse(readFileSync(join(sessionsDir, `${SESSION}.bundle`), 'utf8')) as {
      full: string;
      deltas: string[];
    };
    expect(kept).toEqual({ full: FULL, deltas: [] });

    expect(injected(subagentStart(CLAUDE_PAYLOAD)).context).toContain('write migrations by hand');
  });

  it('keeps nothing under Cursor, though it was served', () => {
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: { harbor: { url: 'http://x/mcp', headers: { Authorization: 'Bearer test-token' } } },
      })
    );
    run(CONTEXT, {
      session_id: SESSION,
      workspace_roots: [repo],
      cursor_version: '2026.04.16-2d20146',
      hook_event_name: 'sessionStart',
    });
    expect(calls().some((c) => c.url.endsWith('/context/session-bundle'))).toBe(true);
    expect(existsSync(join(sessionsDir, `${SESSION}.bundle`))).toBe(false);
  });
});

describe('a subagent serve rides the session report, once', () => {
  function plantEngagedSession(): void {
    mkdirSync(sessionsDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      join(sessionsDir, `${SESSION}.json`),
      JSON.stringify({ sessionId: SESSION, createdAt: now, lastSeenAt: now, reported: false })
    );
    plantKept({ full: FULL, deltas: [] });
    subagentStart(CLAUDE_PAYLOAD);
  }

  const sessionEnd = (): string =>
    run(REPORT, { session_id: SESSION, cwd: repo, hook_event_name: 'SessionEnd' });

  it('sends the queued serve with the report, then drops it from the queue', () => {
    plantEngagedSession();
    expect(queued()).toHaveLength(1);

    sessionEnd();

    const reports = calls().filter((c) => c.url.endsWith('/context/session-report'));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.body.subagentServed).toEqual([
      { agentId: CLAUDE_PAYLOAD.agent_id, ordinals: [1, 2], chars: expect.any(Number) },
    ]);
    // The ordinals, never atom ids, and never the block's text.
    expect(JSON.stringify(reports[0]!.body)).not.toContain('write migrations by hand');
    expect(queued()).toEqual([]);
  });

  it('keeps the serve queued when the report does not land', () => {
    plantEngagedSession();
    writeFileSync(reportStatus, '503');

    sessionEnd();

    expect(queued()).toHaveLength(1);
  });
});
