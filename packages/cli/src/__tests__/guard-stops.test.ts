/**
 * What the guard stopped, per session: the hook writes a row to Harbor's own
 * `guard-stops.jsonl` for every call it refuses or holds, and `harbor thread`
 * reads the session's rows back. Every run is in a scratch HOME and HARBOR_HOME.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runThread } from '../commands/thread.js';
import { guardStopsFile, guardStopsOldFile } from '../paths.js';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const GUARDRAIL = fileURLToPath(new URL('../../hooks/_guardrail.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets.git';
const COMMAND = 'prisma migrate diff --shadow-database-url postgres://me:hunter2secret@db/x';

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-guard-stops-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-guard-stops-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules: [{ id: 'prisma-migrate-diff-shadow', mode: 'block' }] }));
  vi.stubEnv('HARBOR_HOME', harborDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function config(fields: Record<string, unknown>): void {
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], ...fields })
  );
}

function runHook(sessionId: string, command: string, extra: Record<string, unknown> = {}): string {
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      ...extra,
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return result.stdout;
}

function stopRows(): Record<string, unknown>[] {
  const file = join(harborDir, 'guard-stops.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('the hook', () => {
  it('writes one row per refusal, naming the session, the rule and the command with secrets masked', () => {
    config({ toolGuard: true });
    expect(runHook('s-stop', COMMAND)).not.toBe('');
    const rows = stopRows();
    expect(rows).toHaveLength(1);
    const row = rows[0] ?? {};
    expect(row).toMatchObject({
      sessionId: 's-stop',
      outcome: 'denied',
      mode: 'block',
      via: 'command',
      ruleId: 'prisma-migrate-diff-shadow',
    });
    expect(typeof row.rule).toBe('string');
    expect((row.rule as string).length).toBeGreaterThan(0);
    expect(typeof row.code).toBe('string');
    expect(row.subject).toContain('prisma migrate diff');
    expect(row.subject).not.toContain('hunter2secret');
    expect(Number.isFinite(Date.parse(row.at as string))).toBe(true);
  });

  it('writes nothing for a call it lets through, with the guard off, or under a capture pause', () => {
    config({ toolGuard: true });
    runHook('s-ok', 'ls -la');
    config({ toolGuard: false });
    runHook('s-off', COMMAND);
    config({ toolGuard: true, pause: { global: 'capture' } });
    // Still refused: a pause stops the record, never the decision.
    expect(runHook('s-paused', COMMAND)).not.toBe('');
    expect(stopRows()).toEqual([]);
  });

  it("writes a lifted row with the person's reason when their allow-once lets the exact command through", async () => {
    config({ toolGuard: true });
    const { refusalCode } = (await import(fileURLToPath(new URL('../../hooks/_allow-once.mjs', import.meta.url)))) as {
      refusalCode: (ruleId: string, fingerprint: string) => string;
    };
    const now = Date.now();
    writeFileSync(
      join(harborDir, 'allow-once.json'),
      JSON.stringify({
        entries: [
          {
            code: refusalCode('prisma-migrate-diff-shadow', COMMAND.trim()),
            ruleId: 'prisma-migrate-diff-shadow',
            reason: 'throwaway db, token hunter2secret',
            at: new Date(now).toISOString(),
            expiresAt: new Date(now + 600_000).toISOString(),
          },
        ],
      })
    );
    // Let through: the hook says nothing, and writes the lift down for the chat's approval gate.
    expect(runHook('s-lifted', COMMAND)).toBe('');
    const rows = stopRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 's-lifted', outcome: 'lifted', mode: 'block', ruleId: 'prisma-migrate-diff-shadow' });
    expect(rows[0]?.subject).not.toContain('hunter2secret');
    expect(rows[0]?.reason).toContain('throwaway db');
    // The grant is spent: the same command again is refused, and that is a stop row.
    expect(runHook('s-lifted', COMMAND)).not.toBe('');
    expect(stopRows().map((row) => row.outcome)).toEqual(['lifted', 'denied']);
  });

  it('names the same files harbor thread reads', async () => {
    const hook = (await import(GUARDRAIL)) as { GUARD_STOPS_PATH: string; GUARD_STOPS_OLD_PATH: string };
    // The hook module fixed its paths when it loaded; the CLI's are read at call time.
    vi.stubEnv('HARBOR_HOME', join(hook.GUARD_STOPS_PATH, '..'));
    expect(guardStopsFile()).toBe(hook.GUARD_STOPS_PATH);
    expect(guardStopsOldFile()).toBe(hook.GUARD_STOPS_OLD_PATH);
  });
});

describe('harbor thread', () => {
  it("lists the session's own stops, oldest first, from both files, at the turn they happened", async () => {
    config({ toolGuard: true });
    runHook('s-thread', COMMAND);
    runHook('s-other', COMMAND);
    // A row from before the file was moved aside, a person's allow-once (a lift, not a stop), and one that is not JSON.
    writeFileSync(
      join(harborDir, 'guard-stops.1.jsonl'),
      `${JSON.stringify({
        at: '2026-12-10T09:00:30.000Z',
        sessionId: 's-thread',
        outcome: 'asked',
        mode: 'hold',
        via: 'file',
        subject: 'Edit .env',
        ruleId: 'env-edit',
        rule: 'Ask before changing .env',
      })}\n${JSON.stringify({
        at: '2026-12-10T09:00:40.000Z',
        sessionId: 's-thread',
        outcome: 'lifted',
        mode: 'hold',
        via: 'command',
        subject: 'npm publish',
        ruleId: 'publish',
        rule: 'Ask before publishing',
        reason: 'release day',
      })}\nnot json {\n`
    );
    mkdirSync(join(harborDir, 'handoff'), { recursive: true });
    writeFileSync(
      join(harborDir, 'handoff', 'snap-codex-s-thread.json'),
      JSON.stringify({
        v: 1,
        vendor: 'codex',
        sessionId: 's-thread',
        prompts: [
          { at: '2026-12-10T09:00:00.000Z', text: 'set up the env' },
          { at: '2026-12-10T09:01:00.000Z', text: 'now diff the schema' },
        ],
        lastReply: null,
        at: '2026-12-10T09:01:00.000Z',
      })
    );

    const { thread } = await runThread('s-thread', { learnings: async () => [] });

    expect(thread.blocked.map((b) => [b.ruleId, b.outcome, b.via, b.messageIndex])).toEqual([
      ['env-edit', 'asked', 'file', 0],
      ['prisma-migrate-diff-shadow', 'denied', 'command', 1],
    ]);
    expect(thread.blocked[1]?.subject).not.toContain('hunter2secret');
    expect(thread.blocked[0]?.code).toBeNull();
    expect(thread.learned).toEqual([]);
  });
});
