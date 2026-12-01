import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CONTEXT_HOOK = fileURLToPath(
  new URL('../../hooks/session-context.mjs', import.meta.url)
);

const BOUND = 'https://github.com/acme/api';
const OFF = 'https://github.com/dana/side-project';
const OFF_LINE =
  '⚓ Harbor is off in this repo, so your agent gets nothing from Harbor here. ' +
  'To turn it on, run `harbor bind`.';

let home: string;
let harborDir: string;
const repos: string[] = [];

async function repoWithOrigin(origin: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harbor-off-here-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
  repos.push(dir);
  return dir;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-off-here-home-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  // Signed in and set up, with one bound repo that is not the one below. No
  // agent config holds a bearer, so the allowlist refresh cannot leave the
  // machine either: the miss is answered locally.
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:9/v1', origins: [BOUND] })
  );
  writeFileSync(join(harborDir, 'sessions-seen'), '3\n');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  for (const dir of repos.splice(0)) await rm(dir, { recursive: true, force: true });
});

function run(payload: Record<string, unknown>): string {
  const result = spawnSync(process.execPath, [CONTEXT_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout ?? '';
}

const claudeTurn = (cwd: string, sessionId: string): string =>
  run({
    session_id: sessionId,
    cwd,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'rename the settings screen',
  });

const cursorTurn = (cwd: string, sessionId: string): string =>
  run({
    session_id: sessionId,
    workspace_roots: [cwd],
    hook_event_name: 'sessionStart',
    cursor_version: '2026.04.16',
  });

const parse = (stdout: string): Record<string, unknown> =>
  stdout.trim() === '' ? {} : (JSON.parse(stdout) as Record<string, unknown>);

describe('a repo Harbor is off in', () => {
  it('tells the person once, and gives the agent nothing', async () => {
    const dir = await repoWithOrigin(OFF);

    const first = parse(claudeTurn(dir, 's-off-1'));
    expect(first.systemMessage).toBe(OFF_LINE);
    // The agent's context is untouched: the gate turned this repo away.
    expect(first).not.toHaveProperty('hookSpecificOutput');

    // A new session in the same repo, and a later prompt: nothing again.
    expect(claudeTurn(dir, 's-off-2').trim()).toBe('');
    expect(claudeTurn(dir, 's-off-2').trim()).toBe('');
  });

  it('tells it again in the next repo, because it is once per repo', async () => {
    const first = await repoWithOrigin(OFF);
    const second = await repoWithOrigin('https://github.com/dana/client-work');

    expect(parse(claudeTurn(first, 's-a')).systemMessage).toBe(OFF_LINE);
    expect(parse(claudeTurn(second, 's-b')).systemMessage).toBe(OFF_LINE);
  });

  it('keeps no readable list of those repos on the machine', async () => {
    const dir = await repoWithOrigin(OFF);
    claudeTurn(dir, 's-off-3');

    for (const name of readdirSync(harborDir)) {
      const body = readFileSync(join(harborDir, name), 'utf8');
      expect(body).not.toContain('side-project');
    }
    const noticed = JSON.parse(readFileSync(join(harborDir, 'off-repos-noticed.json'), 'utf8'));
    expect(noticed.repos).toHaveLength(1);
    expect(noticed.repos[0]).toMatch(/^[0-9a-f]{16}$/);
  });

  it('says nothing on Cursor, which has no line for the person, and saves the line for a host that does', async () => {
    const dir = await repoWithOrigin(OFF);

    expect(cursorTurn(dir, 's-cursor').trim()).toBe('');
    // Cursor used nothing up: Claude Code in the same repo still gets told.
    expect(parse(claudeTurn(dir, 's-claude')).systemMessage).toBe(OFF_LINE);
  });
});
