import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOKS = join(HERE, '../../hooks');
const ORIGIN = 'https://github.com/acme/widgets.git';

const RECORDED = {
  session_id: '01a15493-b7e1-7d60-b68b-df11e1e6e898',
  turn_id: '01a15493-ba1e-7a71-99a7-9dd07eb54db4',
  transcript_path:
    '/home/dev/.codex/sessions/2026/10/19/rollout-2026-10-19T17-32-09-01a15493-b7e1-7d60-b68b-df11e1e6e898.jsonl',
  cwd: '/work/codex-proj',
  hook_event_name: 'PreToolUse',
  model: 'gpt-6-luna',
  permission_mode: 'bypassPermissions',
  tool_name: 'apply_patch',
  tool_input: {
    command:
      '*** Begin Patch\n*** Update File: db/migrations/001_init.sql\n@@\n CREATE TABLE t (id int);\n+ALTER TABLE t ADD COLUMN name text;\n*** End Patch',
  },
  tool_use_id: 'exec-03c76fff-22b7-4d12-b686-4453b611b4ac',
};

let home: string;
let repo: string;
let harborDir: string;
let codexHome: string;

/** The recorded call, in this test's repo, carrying `patch`. */
function patchCall(patch: string): Record<string, unknown> {
  return { ...structuredClone(RECORDED), cwd: repo, tool_input: { command: patch } };
}

function run(input: unknown) {
  return spawnSync(process.execPath, [join(HOOKS, 'session-toolcontext.mjs')], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      HARBOR_HOME: harborDir,
      CODEX_HOME: codexHome,
      HARBOR_HOST_AGENT: '',
      DEVIN_PROJECT_DIR: '',
    },
  });
}

function decision(stdout: string): unknown {
  return stdout === '' ? null : (JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: unknown } }).hookSpecificOutput?.permissionDecision;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-codex-patch-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-codex-patch-repo-'));
  harborDir = join(home, '.harbor');
  codexHome = join(home, 'codex-home');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(join(repo, 'db', 'migrations'), { recursive: true });
  writeFileSync(join(repo, 'db', 'migrations', '001_init.sql'), 'CREATE TABLE t (id int);\n');
  mkdirSync(harborDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'hooks.json'), '{"hooks": {}}\n');
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true })
  );
  writeFileSync(
    join(harborDir, 'guardrails.json'),
    JSON.stringify({ rules: [{ id: 'probe-migrations-edit', pathGlob: ['**/migrations/**'], mode: 'block' }] })
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe("Codex's apply_patch on PreToolUse", () => {
  it('is refused by a block rule on a file the patch changes', () => {
    const result = run({ ...structuredClone(RECORDED), cwd: repo });
    expect(result.status).toBe(0);
    expect(decision(result.stdout)).toBe('deny');
    expect(result.stdout).toContain('probe-migrations-edit');
  });

  it('is refused when it is the SECOND file of the patch that a rule protects', () => {
    const result = run(
      patchCall('*** Begin Patch\n*** Add File: src/a.ts\n+x\n*** Update File: db/migrations/001_init.sql\n+y\n*** End Patch')
    );
    expect(decision(result.stdout)).toBe('deny');
    expect(result.stdout).toContain('probe-migrations-edit');
  });

  it("is refused when it would delete Codex's hooks file, which switches Harbor off", () => {
    const result = run(patchCall(`*** Begin Patch\n*** Delete File: ${join(codexHome, 'hooks.json')}\n*** End Patch`));
    expect(decision(result.stdout)).toBe('deny');
    expect(result.stdout).toContain(join(codexHome, 'hooks.json'));
    expect(result.stdout).not.toContain('probe-migrations-edit');
  });

  it('runs an ordinary patch with nothing on stdout', () => {
    const result = run(patchCall('*** Begin Patch\n*** Add File: src/b.ts\n+export const b = 1;\n*** End Patch'));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  // The scope: only Codex's payload is read this way, never a host that sends no Codex mark.
  it('leaves a call with neither of Codex\'s marks as it came', () => {
    const { turn_id: _turn, ...rest } = { ...structuredClone(RECORDED), cwd: repo };
    expect(run({ ...rest, transcript_path: '/tmp/session.jsonl' }).stdout).toBe('');
  });
});
