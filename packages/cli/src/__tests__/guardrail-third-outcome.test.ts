import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ALLOW_ONCE = fileURLToPath(new URL('../../hooks/_allow-once.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/widgets.git';

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-third-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-third-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true })
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function arm(rules: Array<{ id: string; mode: string }>): void {
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }));
}

type Vendor = 'claude' | 'codex' | 'cursor';

/** One PreToolUse Bash call, in the payload shape `vendor` sends. */
function run(command: string, vendor: Vendor = 'claude'): { stdout: string; payload: Record<string, unknown> | null } {
  const input: Record<string, unknown> = {
    session_id: 'third',
    cwd: repo,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
  };
  if (vendor === 'codex') {
    input.turn_id = 'turn_01';
    input.transcript_path = '/home/.codex/sessions/2026/10/05/rollout-2026-10-05T10-00-00-abc.jsonl';
  }
  if (vendor === 'cursor') input.cursor_version = '2026.10.01';
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return { stdout: result.stdout, payload: result.stdout === '' ? null : (JSON.parse(result.stdout) as Record<string, unknown>) };
}

function decisionOf(payload: Record<string, unknown> | null): { decision: string; reason: string } | null {
  if (payload === null) return null;
  if (typeof payload.permission === 'string') {
    return { decision: payload.permission, reason: String(payload.user_message ?? '') };
  }
  const inner = payload.hookSpecificOutput as Record<string, unknown>;
  return { decision: String(inner.permissionDecision), reason: String(inner.permissionDecisionReason ?? '') };
}

function codeIn(reason: string): string {
  const match = reason.match(/harbor (?:allow-once|dispute) ([0-9A-Z]{6})/);
  expect(match, `no code in: ${reason}`).not.toBeNull();
  return match![1]!;
}

function fires(): Array<Record<string, unknown>> {
  const path = join(harborDir, 'guardrail-fires.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** `harbor allow-once` as the CLI runs it: through the hook module, in this harbor home. */
function grant(code: string, because: string): void {
  const script = `
    const m = await import(${JSON.stringify(`file://${ALLOW_ONCE}`)});
    const r = m.findRefusal(${JSON.stringify(code)});
    if (!r) { console.error('no refusal'); process.exit(3); }
    m.grantAllowOnce(r, ${JSON.stringify(because)});
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  expect(result.status, result.stderr).toBe(0);
}

describe('HOLD', () => {
  beforeEach(() => arm([{ id: 'git-push-force', mode: 'hold' }]));

  it('asks on Claude Code, with the reason and a way to dispute, and no allow-once', () => {
    const d = decisionOf(run('git push --force origin main').payload);
    expect(d?.decision).toBe('ask');
    expect(d?.reason).toContain('Held by the git-push-force guardrail');
    expect(d?.reason).toContain('It runs only if you approve it here.');
    expect(d?.reason).toContain('harbor dispute');
    expect(d?.reason).not.toContain('allow-once');
  });

  it('refuses on Codex, which rejects ask, and names the code a person lifts it with', () => {
    const d = decisionOf(run('git push --force origin main', 'codex').payload);
    expect(d?.decision).toBe('deny');
    expect(d?.reason).toContain('A person must confirm this call');
    expect(d?.reason).toMatch(/harbor allow-once [0-9A-Z]{6} --because/);
  });

  it('refuses on Cursor, whose preToolUse acts on deny only, in its own flat form', () => {
    const { payload } = run('git push --force origin main', 'cursor');
    expect(payload?.permission).toBe('deny');
    expect(String(payload?.user_message)).toMatch(/harbor allow-once [0-9A-Z]{6}/);
    expect(payload).not.toHaveProperty('hookSpecificOutput');
  });

  it('records the fire as hold', () => {
    run('git push --force origin main');
    expect(fires().map((f) => f.mode)).toEqual(['hold']);
  });

  it('remembers the refusal on this machine, without sending anything', () => {
    const d = decisionOf(run('git push --force origin main', 'codex').payload);
    const code = codeIn(d!.reason);
    const refusals = JSON.parse(readFileSync(join(harborDir, 'refusals.json'), 'utf8')) as { entries: Array<Record<string, unknown>> };
    expect(refusals.entries).toHaveLength(1);
    expect(refusals.entries[0]).toMatchObject({ code, ruleId: 'git-push-force', mode: 'hold', vendor: 'codex', via: 'command' });
  });
});

describe('allow-once', () => {
  beforeEach(() => arm([{ id: 'git-reset-hard', mode: 'block' }]));

  it('gives one retry of the same command the same code', () => {
    const first = codeIn(decisionOf(run('git reset --hard HEAD~1').payload)!.reason);
    const again = codeIn(decisionOf(run('git reset --hard HEAD~1').payload)!.reason);
    const other = codeIn(decisionOf(run('git reset --hard origin/main').payload)!.reason);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it('lets exactly the refused call through once, and puts the reason on its fire', () => {
    const code = codeIn(decisionOf(run('git reset --hard HEAD~1').payload)!.reason);
    grant(code, 'throwing away a scratch commit');

    expect(run('git reset --hard HEAD~1').stdout, 'the granted call must run').toBe('');
    expect(decisionOf(run('git reset --hard HEAD~1').payload)?.decision, 'and only once').toBe('deny');

    const lifted = fires().filter((f) => typeof f.exceptionReason === 'string');
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toMatchObject({ candidate: 'git-reset-hard', mode: 'block', exceptionReason: 'throwing away a scratch commit' });
  });

  it('does not let a different call through on the grant', () => {
    const code = codeIn(decisionOf(run('git reset --hard HEAD~1').payload)!.reason);
    grant(code, 'scratch');
    expect(decisionOf(run('git reset --hard origin/main').payload)?.decision).toBe('deny');
    // The grant is still waiting for the call it was for.
    expect(run('git reset --hard HEAD~1').stdout).toBe('');
  });

  it('lifts a HOLD on Codex the same way', () => {
    arm([{ id: 'git-push-force', mode: 'hold' }]);
    const code = codeIn(decisionOf(run('git push -f', 'codex').payload)!.reason);
    grant(code, 'release branch');
    expect(run('git push -f', 'codex').stdout).toBe('');
  });
});

describe('two rules on one call', () => {
  beforeEach(() =>
    arm([
      { id: 'git-push-force', mode: 'hold' },
      { id: 'git-reset-hard', mode: 'block' },
    ])
  );

  it('blocks when one rule holds and another blocks', () => {
    const d = decisionOf(run('git push --force && git reset --hard').payload);
    expect(d?.decision).toBe('deny');
    expect(d?.reason).toContain('Blocked by the git-reset-hard guardrail');
  });

  it('spends no grant while another rule still refuses the call', () => {
    const command = 'git push --force && git reset --hard';
    const blockCode = codeIn(decisionOf(run(command).payload)!.reason);
    grant(blockCode, 'scratch');
    // The block is lifted, the hold is not: Claude Code asks, and the call has not run.
    const d = decisionOf(run(command).payload);
    expect(d?.decision).toBe('ask');
    const waiting = JSON.parse(readFileSync(join(harborDir, 'allow-once.json'), 'utf8')) as { entries: unknown[] };
    expect(waiting.entries, 'the block grant must still be waiting').toHaveLength(1);
  });
});

describe('the verbs a person types', () => {
  beforeEach(() => arm([{ id: 'git-reset-hard', mode: 'block' }]));

  it.each([
    ['harbor allow-once ABC123 --because "I said so"'],
    ['npx harborloop@latest allow-once ABC123 --because x'],
    ['harbor dispute ABC123 "the rule is wrong"'],
  ])('refuses the agent its own %s', (command) => {
    const d = decisionOf(run(command).payload);
    expect(d?.decision).toBe('deny');
    expect(d?.reason).toContain('a person types it in their own terminal');
  });

  it('leaves every other harbor verb alone', () => {
    expect(run('harbor doctor').stdout).toBe('');
    expect(run('harbor check "git push --force"').stdout).toBe('');
  });

  it('does nothing when guardrails are off on the machine', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: false })
    );
    expect(run('harbor allow-once ABC123 --because x').stdout).toBe('');
  });
});
