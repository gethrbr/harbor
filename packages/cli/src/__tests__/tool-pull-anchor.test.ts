/**
 * The per-file pull names the file it is asking about,
 * and a block the server ANCHORED to that file is injected without the local
 * token-overlap filter.
 *
 * Runs the BUILT hook (`../../hooks/`) against a stub server, the way
 * `tool-pull-read.test.ts` does. The stub returns whatever block and anchored
 * ids the test hands it, so the two cases differ only in the server's answer.
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// test exercises the built hook's own path helper.
import { anchorPathFor } from '../../hooks/session-toolcontext.mjs';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/anchors.git';

/** A rule whose words share nothing with the edit below, so only an anchor can admit it. */
const RULE_BLOCK =
  '<knowledge_graph>\n## Relevant Conventions\n- [#1][conv] Pitch features get their own sidebar entry; never nest one under Settings.\n</knowledge_graph>';

let home = '';
let repo = '';
let harborDir = '';
let callLog = '';
let server: ChildProcess;

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const [log, block, anchored] = process.argv.slice(1);
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.endsWith('/context/session-bundle')) {
      appendFileSync(log, body + '\\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ block, anchoredAtomIds: anchored === 'yes' ? ['atom-1'] : [] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

async function startStub(anchored: boolean): Promise<void> {
  server = spawn(
    process.execPath,
    ['--input-type=module', '-e', STUB_SOURCE, callLog, RULE_BLOCK, anchored ? 'yes' : 'no'],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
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
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-anchor-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-anchor-repo-'));
  harborDir = join(home, '.harbor');
  callLog = join(repo, 'bundle-calls.jsonl');
  writeFileSync(callLog, '', 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  appendFileSync(callLog, '');
});

afterEach(async () => {
  server?.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function edit(sessionId: string, file: string, change: string): string {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      cwd: repo,
      hook_event_name: 'PostToolUse',
      session_id: sessionId,
      tool_name: 'Edit',
      tool_input: { file_path: join(repo, file), old_string: '', new_string: change },
      tool_response: {},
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

/** An edit whose words share nothing with the rule: the overlap filter alone would drop the block. */
const UNRELATED_CHANGE = 'const total = rows.reduce((acc, row) => acc + row.amount, 0);';

describe('the per-file pull names the file and honours an anchor', () => {
  it('sends the repo-relative path of the touched file as toolPath', async () => {
    await startStub(false);
    edit('s1', 'src/components/nav-main.tsx', UNRELATED_CHANGE);

    const calls = bundleCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.toolContext).toBe(true);
    expect(calls[0]!.toolPath).toBe('src/components/nav-main.tsx');
  });

  it('injects a block the server anchored to the file, with its own lead, even with no word overlap', async () => {
    await startStub(true);
    const out = injected(edit('s2', 'src/components/nav-main.tsx', UNRELATED_CHANGE));

    expect(out).toContain('Harbor rules bound to this file');
    expect(out).toContain('Pitch features get their own sidebar entry');
  });

  it('still filters an unanchored block by word overlap', async () => {
    await startStub(false);
    const out = injected(edit('s3', 'src/components/nav-main.tsx', UNRELATED_CHANGE));

    expect(out).toBe('');
  });
});

describe('anchorPathFor', () => {
  it('is repo-relative inside a checkout and ~-relative under home', () => {
    expect(anchorPathFor(join(repo, 'packages', 'cli', 'x.mjs'), repo)).toBe('packages/cli/x.mjs');
    expect(anchorPathFor(join(homedir(), '.claude.json'), repo)).toBe('~/.claude.json');
  });
});
