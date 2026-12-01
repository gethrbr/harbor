import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));

/** Transcribed from the codex binary's `PreToolUsePermissionDecisionWire`. */
const CODEX_DECISION_ENUM = ['allow', 'deny', 'ask'];

/**
 * Of that enum Codex honours exactly one on PreToolUse. The other two produce
 * `PreToolUse hook returned unsupported permissionDecision:allow` / `:ask`, which are
 * literal strings in the binary.
 */
const CODEX_HONOURS = 'deny';

const CODEX_REJECTS = ['continue', 'stopReason', 'suppressOutput'];

/** Properties `PreToolUseHookSpecificOutputWire` declares, with additionalProperties false. */
const CODEX_ALLOWED_KEYS = [
  'additionalContext',
  'hookEventName',
  'permissionDecision',
  'permissionDecisionReason',
  'updatedInput',
];

let home: string;
let repo: string;
let harborDir: string;
const ORIGIN = 'https://github.com/acme/widgets.git';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-deny-wire-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-deny-wire-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  // The built-in remedy names this repo's own script, and is offered only where it exists.
  mkdirSync(join(repo, 'packages/backend/scripts'), { recursive: true });
  writeFileSync(join(repo, 'packages/backend/scripts/db.sh'), '#!/bin/sh\n');
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true })
  );
  writeFileSync(
    join(harborDir, 'guardrails.json'),
    JSON.stringify({ rules: [{ id: 'prisma-migrate-diff-shadow', mode: 'block' }] })
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function denyPayload(): Record<string, unknown> {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      session_id: 'wire',
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'prisma migrate diff --shadow-database-url X' },
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  expect(result.stdout, 'the hook refused nothing, so there is no payload to check').not.toBe('');
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('the refusal Claude and Codex both receive', () => {
  it('is the nested form, with the event name Codex requires as a const', () => {
    const inner = denyPayload().hookSpecificOutput as Record<string, unknown>;
    expect(inner).toBeTypeOf('object');
    expect(inner.hookEventName).toBe('PreToolUse');
  });

  it('decides with the one enum value Codex honours', () => {
    const inner = denyPayload().hookSpecificOutput as Record<string, unknown>;
    expect(CODEX_DECISION_ENUM).toContain(inner.permissionDecision);
    expect(inner.permissionDecision).toBe(CODEX_HONOURS);
  });

  it('carries a non-empty reason, without which Codex discards the deny', () => {
    const inner = denyPayload().hookSpecificOutput as Record<string, unknown>;
    expect(typeof inner.permissionDecisionReason).toBe('string');
    expect((inner.permissionDecisionReason as string).trim().length).toBeGreaterThan(0);
  });

  it.each(CODEX_REJECTS.map((k) => [k]))('does not send %s, which Codex rejects', (key) => {
    const payload = denyPayload();
    expect(payload).not.toHaveProperty(key);
    expect(payload.hookSpecificOutput as Record<string, unknown>).not.toHaveProperty(key);
  });

  // `additionalProperties: false` in Codex's schema, so an extra key is not ignored.
  it('sends no key outside the schema Codex declares', () => {
    const inner = denyPayload().hookSpecificOutput as Record<string, unknown>;
    for (const key of Object.keys(inner)) expect(CODEX_ALLOWED_KEYS).toContain(key);
  });

  it('sends the remedy through, since the reason is the only channel to the model', () => {
    const inner = denyPayload().hookSpecificOutput as Record<string, unknown>;
    expect(inner.permissionDecisionReason).toContain('./scripts/db.sh diff');
  });
});

describe('the refusal Cursor receives', () => {
  it('is the flat form, with the reason in the field Cursor shows the model', () => {
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 'wire',
        cursor_version: '2026.04.16',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'prisma migrate diff --shadow-database-url X' },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    });
    const payload = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(payload.permission).toBe('deny');
    expect(payload.user_message).toContain('./scripts/db.sh diff');
    // Not the nested form: that only reaches the model behind Cursor's remote gate.
    expect(payload).not.toHaveProperty('hookSpecificOutput');
  });
});

describe('the refusal Devin receives', () => {
  const run = (toolName: string, env: Record<string, string>) =>
    spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 'wire',
        prompt_id: 'turn-1',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_input: { command: 'prisma migrate diff --shadow-database-url X' },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, ...env },
    });

  it('refuses its `exec` with exit 2 and the reason on stderr', () => {
    const result = run('exec', { DEVIN_PROJECT_DIR: repo });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('./scripts/db.sh diff');
    expect(result.stdout).toBe('');
  });

  it('refuses the same way if Devin hands over Claude\'s name for the tool', () => {
    const result = run('Bash', { DEVIN_PROJECT_DIR: repo });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('./scripts/db.sh diff');
  });

  it('refuses a HOLD rather than asking, since Devin promises no ask on this event', () => {
    writeFileSync(
      join(harborDir, 'guardrails.json'),
      JSON.stringify({ rules: [{ id: 'prisma-migrate-diff-shadow', mode: 'hold' }] })
    );
    const result = run('exec', { DEVIN_PROJECT_DIR: repo });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('prisma-migrate-diff-shadow');
  });

  // The control: `exec` is Devin's name, read as the shell only when Devin is the host.
  it('leaves an `exec` alone from a host that is not Devin', () => {
    const result = run('exec', {});
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it("leaves Codex and Cursor started from a Devin shell each their own refusal", () => {
    const from = (extra: Record<string, unknown>) =>
      spawnSync(process.execPath, [TOOL_HOOK], {
        input: JSON.stringify({
          session_id: 'wire',
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_input: { command: 'prisma migrate diff --shadow-database-url X' },
          ...extra,
        }),
        encoding: 'utf8',
        env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, DEVIN_PROJECT_DIR: repo },
      });
    const codex = from({
      tool_name: 'Bash',
      turn_id: 'turn-1',
      transcript_path: join(home, '.codex', 'sessions', '2026', '10', '19', 'rollout-2026-10-19T10-00-00-0f8fad5b.jsonl'),
    });
    expect(codex.status).toBe(0);
    expect(JSON.parse(codex.stdout)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    const cursor = from({ tool_name: 'Shell', cursor_version: '2026.10.01' });
    expect(cursor.status).toBe(0);
    expect(JSON.parse(cursor.stdout)).toMatchObject({ permission: 'deny' });
  });
});

describe('the refusal never tells the agent how to switch guardrails off', () => {
  /** Arms a harbor home with a blocking rule, and returns the reason of one refusal. */
  const refusalFrom = (dir: string): string => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true })
    );
    writeFileSync(
      join(dir, 'guardrails.json'),
      JSON.stringify({ rules: [{ id: 'prisma-migrate-diff-shadow', mode: 'block' }] })
    );
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 'wire',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'prisma migrate diff --shadow-database-url X' },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: dir },
    });
    const payload = JSON.parse(result.stdout) as Record<string, unknown>;
    const inner = payload.hookSpecificOutput as Record<string, unknown>;
    // The positive control: this is a refusal, so the absence below means something.
    expect(inner.permissionDecision).toBe('deny');
    return inner.permissionDecisionReason as string;
  };

  it.each([['the default home', '.harbor'], ['a second home', '.harbor-dev']])(
    'under %s',
    (_label, dirName) => {
      const reason = refusalFrom(join(home, dirName));

      expect(reason).toContain('prisma-migrate-diff-shadow');
      expect(reason).not.toContain('toolGuard');
      expect(reason).not.toContain('synced-origins.json');
      expect(reason).toContain('A person can still run it in their own terminal.');
    }
  );
});

describe('the harness itself', () => {
  it('is testing the built hook, not a stale copy', () => {
    expect(existsSync(TOOL_HOOK)).toBe(true);
  });
});
