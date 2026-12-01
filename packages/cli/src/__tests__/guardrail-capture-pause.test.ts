import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets.git';
/** The command the armed rule below matches. Same pair `guardrail-deny-wire` uses. */
const BLOCKED = 'prisma migrate diff --shadow-database-url X';

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-pause-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-pause-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'guardrails.json'),
    JSON.stringify({ rules: [{ id: 'prisma-migrate-diff-shadow', mode: 'block' }] })
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** Write the synced config, merging whatever pause / toolGuard shape the case needs. */
function config(extra: Record<string, unknown>): void {
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], ...extra })
  );
}

/** Run the PreToolUse/Bash arm and return whether it refused. */
function refused(command = BLOCKED): boolean {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      session_id: 'pause',
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  if (result.stdout.trim() === '') return false;
  const payload = JSON.parse(result.stdout) as {
    hookSpecificOutput?: { permissionDecision?: string };
  };
  return payload.hookSpecificOutput?.permissionDecision === 'deny';
}

/** Rows written to the local fire ledger. The thing a capture pause must still stop. */
function fires(): unknown[] {
  const path = join(harborDir, 'guardrail-fires.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as unknown);
}

/** The three spellings of "capture is paused" a machine can actually be in. */
const PAUSES: [string, Record<string, unknown>][] = [
  ['pause.global', { toolGuard: true, pause: { global: 'capture' } }],
  ['a per-repo pause', { toolGuard: true, pause: { repos: { [ORIGIN]: 'capture' } } }],
  ['the legacy capture:false key', { toolGuard: true, capture: false }],
];

describe('a capture pause stops the record, never the decision', () => {
  it.each(PAUSES)('still refuses an armed block rule under %s', (_name, extra) => {
    config(extra);
    expect(refused()).toBe(true);
  });

  it.each(PAUSES)('and writes no fire to the ledger under %s', (_name, extra) => {
    config(extra);
    refused();
    expect(fires()).toEqual([]);
  });
});

describe('the switches that are supposed to stop it, still do', () => {
  it('does not refuse when toolGuard is off, capture paused or not', () => {
    config({ toolGuard: false, pause: { global: 'capture' } });
    expect(refused()).toBe(false);
    config({ toolGuard: false });
    expect(refused()).toBe(false);
  });

  it('does not refuse when the repo is paused off entirely', () => {
    config({ toolGuard: true, pause: { global: 'off' } });
    expect(refused()).toBe(false);
    expect(fires()).toEqual([]);
  });
});

describe('the unpaused path still does both halves', () => {
  it('refuses AND records the fire when capture is running', () => {
    config({ toolGuard: true });
    expect(refused()).toBe(true);
    const rows = fires() as { candidate?: string; mode?: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].candidate).toBe('prisma-migrate-diff-shadow');
    expect(rows[0].mode).toBe('block');
  });

  /**
   * The observe rung is still gated on capture: a command that matches an observe
   * candidate writes a row when capture runs and none when it is paused, and neither
   * case stops anything. Without this, "the decision survives" could have been
   * implemented as "everything survives".
   */
  it('records an observe fire with capture on, and none with it paused', () => {
    // A built-in counts only once a rule names it, so this one is turned on to watch.
    writeFileSync(
      join(harborDir, 'guardrails.json'),
      JSON.stringify({
        rules: [
          { id: 'prisma-migrate-diff-shadow', mode: 'block' },
          { id: 'git-push-force', mode: 'observe' },
        ],
      })
    );
    config({ toolGuard: true });
    expect(refused('git push --force')).toBe(false);
    expect(fires()).toHaveLength(1);

    config({ toolGuard: true, pause: { global: 'capture' } });
    const before = fires().length;
    expect(refused('git push --force')).toBe(false);
    expect(fires()).toHaveLength(before);
  });
});
