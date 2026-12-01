/**
 * The lookup channel end to end, through the
 * BUILT hook: a grep-family Bash call sends only the extracted term, the answer
 * lands under the lookup lead, a repeat in the session asks nothing, and a pipe
 * filter asks nothing.
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/lookups.git';
const ANSWER =
  '<knowledge_graph>\n## Relevant Conventions\n- [#1][conv] PLAN_COST_CEILING_PER_USER is 35% of the annual user price.\n</knowledge_graph>';

let home = '';
let repo = '';
let harborDir = '';
let callLog = '';
let server: ChildProcess;

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const [log, block] = process.argv.slice(1);
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      appendFileSync(log, body + '\\n');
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
  home = await mkdtemp(join(tmpdir(), 'harbor-lookup-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-lookup-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'bundle-calls.jsonl');
  writeFileSync(callLog, '', 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, callLog, ANSWER], {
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
    JSON.stringify({
      mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } },
    })
  );
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN] }));
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function bash(sessionId: string, command: string): string {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      cwd: repo,
      hook_event_name: 'PostToolUse',
      session_id: sessionId,
      tool_name: 'Bash',
      tool_input: { command, description: 'search' },
      tool_response: { stdout: 'packages/x.ts:3:PLAN_COST_CEILING_PER_USER = 0.35', stderr: '' },
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout ?? '';
}

const injected = (stdout: string): string => {
  if (stdout.trim() === '') return '';
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
};

function bundleCalls(): Array<Record<string, unknown>> {
  return readFileSync(callLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('the lookup channel on a grep', () => {
  it('sends only the identifier, never the command, and injects the answer under the lookup lead', () => {
    const out = injected(bash('l1', 'rg -n "PLAN_COST_CEILING_PER_USER" packages/backend'));

    const calls = bundleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.toolContext).toBe(true);
    expect(calls[0]!.lookupTerms).toEqual(['PLAN_COST_CEILING_PER_USER']);
    expect(calls[0]!.taskContext).toBe('PLAN_COST_CEILING_PER_USER');
    expect(JSON.stringify(calls[0])).not.toContain('rg -n');
    expect(JSON.stringify(calls[0])).not.toContain('packages/backend');
    expect(out).toContain('Harbor has recorded about `PLAN_COST_CEILING_PER_USER`');
    expect(out).toContain('35% of the annual user price');
  });

  it('asks a term once per session, and nothing for a pipe filter or a plain word', () => {
    bash('l2', 'rg -n PLAN_COST_CEILING_PER_USER packages/');
    bash('l2', 'grep -rn PLAN_COST_CEILING_PER_USER packages/');
    bash('l2', 'git log --oneline | grep PLAN_COST_CEILING_PER_USER');
    bash('l2', 'grep -rn harbor packages/');

    expect(bundleCalls()).toHaveLength(1);
  });
});
