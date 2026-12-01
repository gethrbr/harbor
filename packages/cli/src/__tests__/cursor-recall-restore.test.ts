import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CONTEXT_HOOK = fileURLToPath(
  new URL('../../hooks/session-context.mjs', import.meta.url)
);
const COMPACT_HOOK = fileURLToPath(
  new URL('../../hooks/session-compact.mjs', import.meta.url)
);
const TOOL_HOOK = fileURLToPath(
  new URL('../../hooks/session-toolcontext.mjs', import.meta.url)
);

const ORIGIN = 'https://github.com/acme/repo';
const MCP_KEY = 'harbor';
const CURSOR_VERSION = '2026.04.16';
/** A path with a distinctive basename, so the per-file arm's filter can pass. */
const EDITED = 'packages/backend/src/services/machine-delivery.service.ts';
const BLOCK =
  '<knowledge_graph>\n- [#1][conv] machine-delivery.service.ts rolls up per machine\n</knowledge_graph>';

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;
let callLog: string;

/** Same reason as `recall-redelivery.test.ts`: `spawnSync` blocks our loop. */
const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
const block = process.argv[2];
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      appendFileSync(log, body + '\\n');
      // 🔴 The REAL validator, replicated. This stub used to
      // answer 200 to any body at all, and that is precisely what hid the bug
      // this file exists to guard: Cursor's turn-1 bundle carries an empty
      // \`taskContext\` (its recall rides \`sessionStart\`, which has no prompt) and
      // the server rejected it with a 400 for the whole life of the feature. A
      // stub that accepts everything asserts our beliefs about our own server,
      // which is the same failure this file's header warns about one layer out.
      const parsed = JSON.parse(body || '{}');
      if (typeof parsed.taskContext !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'taskContext must be a string' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ block }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-cursor-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-cursor-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'bundle-calls.jsonl');
  writeFileSync(callLog, '', 'utf8');

  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, callLog, BLOCK],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;

  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(
    join(home, '.cursor', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        [MCP_KEY]: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer cursor-token' } },
      },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [ORIGIN] })
  );
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function run(hook: string, payload: Record<string, unknown>): string {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout ?? '';
}

const sessionStart = (sessionId: string): string =>
  run(CONTEXT_HOOK, {
    session_id: sessionId,
    workspace_roots: [repo],
    hook_event_name: 'sessionStart',
    cursor_version: CURSOR_VERSION,
  });

/** Cursor compacts. Latches, injects nothing. */
const compact = (sessionId: string): string =>
  run(COMPACT_HOOK, {
    session_id: sessionId,
    workspace_roots: [repo],
    hook_event_name: 'preCompact',
    cursor_version: CURSOR_VERSION,
  });

function edit(sessionId: string, file = EDITED, cursor = true): string {
  return run(TOOL_HOOK, {
    session_id: sessionId,
    workspace_roots: [repo],
    cwd: repo,
    hook_event_name: cursor ? 'postToolUse' : 'PostToolUse',
    tool_name: 'Write',
    tool_input: {
      file_path: join(repo, file),
      content: 'export function readInventory() { return null; }\n',
    },
    ...(cursor ? { cursor_version: CURSOR_VERSION } : {}),
  });
}

/** Cursor consumes a TOP-LEVEL `additional_context` and nothing else. */
const injected = (stdout: string): string => {
  if (stdout.trim() === '') return '';
  return (JSON.parse(stdout) as { additional_context?: string }).additional_context ?? '';
};

function outcomes(sessionId: string): string[] {
  const path = join(harborDir, 'recall-outcomes.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { sessionId: string; outcome: string })
    .filter((r) => r.sessionId === sessionId)
    .map((r) => r.outcome);
}

/** This session's marker, as the hooks left it on disk. */
function marker(sessionId: string): Record<string, unknown> {
  const path = join(harborDir, 'cli-sessions', `${sessionId}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function bundleCalls(): Array<Record<string, unknown>> {
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('recall survives a compaction under Cursor', () => {
  it('re-serves the bundle on the first edit after a compaction', () => {
    expect(injected(sessionStart('c1'))).toContain(BLOCK);
    compact('c1');

    const restored = injected(edit('c1'));
    expect(restored).toContain(BLOCK);
    expect(outcomes('c1')).toEqual(['delivered', 'redelivered-after-compact']);
  });

  it('says what happened, inside the fence the instructions look for', () => {
    sessionStart('c2');
    compact('c2');

    const restored = injected(edit('c2'));
    expect(restored).toContain('<prior_knowledge>');
    expect(restored).toContain('compacted');
  });

  it('asks turn 1’s question, not the per-file one', () => {
    sessionStart('c3');
    compact('c3');
    edit('c3');

    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toHaveProperty('charBudget');
    expect(calls[1]!.includeAlwaysInject).not.toBe(false);
    expect(calls[1]!.toolContext).not.toBe(true);
    expect(String(calls[1]!.taskContext)).toContain('machine-delivery.service.ts');
  });

  it('does not re-serve on the edits that follow', () => {
    sessionStart('c4');
    compact('c4');
    edit('c4');
    edit('c4', 'packages/frontend/app/routes/app/context/distribution.tsx');

    expect(outcomes('c4').filter((o) => o === 'redelivered-after-compact')).toHaveLength(1);
  });

  it('leaves an uncompacted session on the per-file path', () => {
    sessionStart('c5');
    edit('c5');

    expect(outcomes('c5')).not.toContain('redelivered-after-compact');
    const calls = bundleCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ charBudget: 700, includeAlwaysInject: false });
  });

  it('does not repair on a host whose prompt event already does', () => {
    // A Claude-shaped session, latched: no `cursor_version` on any payload.
    run(CONTEXT_HOOK, {
      session_id: 'c6',
      cwd: repo,
      prompt: 'start the work',
      transcript_path: join(repo, 'session.jsonl'),
    });
    run(COMPACT_HOOK, { session_id: 'c6', cwd: repo, hook_event_name: 'PostCompact' });
    edit('c6', EDITED, false);

    expect(outcomes('c6')).not.toContain('redelivered-after-compact');
    expect(marker('c6').contextReset).toBe(true);
  });

  it('spends nothing repairing a session that never held context', () => {
    sessionStart('c7');
    // The state a 204 at session start leaves: a marker, and no delivery on it.
    // Forged rather than provoked because the stub always has something to say,
    // and the gate is worth testing directly rather than through the server.
    const stripped = { ...marker('c7') };
    delete stripped.deliveredAt;
    writeFileSync(
      join(harborDir, 'cli-sessions', 'c7.json'),
      JSON.stringify(stripped),
      'utf8'
    );
    compact('c7');
    const before = bundleCalls().length;
    edit('c7');

    expect(outcomes('c7')).not.toContain('redelivered-after-compact');
    expect(outcomes('c7')).not.toContain('context-lost');
    // The per-file lookup still runs; what must not appear is a second, wide
    // call beside it. One call after the latch, and it is the narrow one.
    const after = bundleCalls().slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ charBudget: 700 });
  });

  it('does not retry a failed repair on every subsequent edit', () => {
    sessionStart('c8');
    compact('c8');
    server.kill();
    edit('c8');

    expect(outcomes('c8')).toContain('context-lost');
    expect(marker('c8').contextReset).toBeUndefined();
  });
});
