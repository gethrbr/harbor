import { spawnSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AllowOnceCommand from '../commands/allow-once.js';
import type * as CheckCommand from '../commands/check.js';
import type * as DisputeCommand from '../commands/dispute.js';
import type * as GuardrailTestCommand from '../commands/guardrail-test.js';
import type * as Rules from '../guardrail-rules.js';
import type * as Index from '../index.js';
import type * as Transcripts from '../transcripts.js';

const ORIGIN = 'https://github.com/acme/widgets.git';
/** The origin as `repoOrigin` reads it back from the repo. */
const REPO_ORIGIN = 'https://github.com/acme/widgets';
const ENDPOINTS = { apiUrl: 'https://api.test/v1', mcpUrl: 'https://mcp.test', webUrl: 'https://app.test' };
const NOW = Date.now();
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const DAY = 24 * 60 * 60_000;

let home: string;
let repo: string;
let harborDir: string;

// Every module reads HARBOR_HOME when it is imported, so each test imports them fresh.
let allowOnceCommand: typeof AllowOnceCommand;
let checkCommand: typeof CheckCommand;
let disputeCommand: typeof DisputeCommand;
let guardrailTest: typeof GuardrailTestCommand;
let rules: typeof Rules;
let cli: typeof Index;
let transcripts: typeof Transcripts;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-person-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-person-repo-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true })
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
  writeFileSync(join(harborDir, 'auth.json'), JSON.stringify({ runnerToken: 'runner-token', workspaceId: 'ws_1', workspaceName: 'ws_1', apiUrl: 'https://api.test/v1', edition: 'local', signedInAt: '' }));
  vi.resetModules();
  allowOnceCommand = await import('../commands/allow-once.js');
  checkCommand = await import('../commands/check.js');
  disputeCommand = await import('../commands/dispute.js');
  guardrailTest = await import('../commands/guardrail-test.js');
  rules = await import('../guardrail-rules.js');
  cli = await import('../index.js');
  transcripts = await import('../transcripts.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function arm(list: Array<{ id: string; mode: string }>): void {
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules: list }));
}

function jsonl(path: string, rows: unknown[]): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

let toolId = 0;
function claudeBash(command: string, sessionId: string, at = iso(60_000), id = `toolu_${++toolId}`): unknown {
  return {
    type: 'assistant',
    timestamp: at,
    cwd: repo,
    sessionId,
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  };
}

function codexItem(payload: Record<string, unknown>): unknown {
  return { type: 'response_item', timestamp: iso(60_000), payload };
}

function plantHistory(): Transcripts.TranscriptRoots {
  const roots = transcripts.transcriptRoots({}, home);

  const claudeMain = [
    ...Array.from({ length: 137 }, () => claudeBash('ls -la', 's-claude')),
    claudeBash('git reset --hard HEAD~1', 's-claude', iso(60_000), 'toolu_match_1'),
    claudeBash('cd sub && git reset --hard', 's-claude'),
    claudeBash('git reset --hard', 's-claude', iso(40 * DAY)),
    {
      type: 'assistant',
      timestamp: iso(60_000),
      cwd: repo,
      sessionId: 's-claude',
      message: {
        content: [
          { type: 'tool_use', id: 'toolu_w', name: 'Write', input: { file_path: join(repo, 'a.ts') } },
          { type: 'tool_use', id: 'toolu_m', name: 'mcp__harbor__harbor_get_knowledge', input: {} },
        ],
      },
    },
  ];
  jsonl(join(roots.claude, '-repo', 's-claude.jsonl'), claudeMain);
  // A subagent one level down: one new call, and a copy of a call the parent already had.
  jsonl(join(roots.claude, '-repo', 's-claude', 'subagents', 'agent-1.jsonl'), [
    claudeBash('git reset --hard origin/main', 's-claude'),
    claudeBash('git reset --hard HEAD~1', 's-claude', iso(60_000), 'toolu_match_1'),
  ]);
  jsonl(
    join(roots.claude, '-other', 's-claude-2.jsonl'),
    Array.from({ length: 10 }, () => claudeBash('npm test', 's-claude-2'))
  );

  // Codex: every spelling of a shell call it has used.
  jsonl(join(roots.codex, '2026', '10', '05', 'rollout-2026-10-05T10-00-00-abc.jsonl'), [
    { type: 'session_meta', payload: { id: 's-codex', cwd: repo } },
    ...Array.from({ length: 37 }, (_, i) =>
      codexItem({ type: 'function_call', name: 'shell', call_id: `c_${i}`, arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }) })
    ),
    codexItem({ type: 'function_call', name: 'exec_command', call_id: 'c_m1', arguments: JSON.stringify({ cmd: 'git reset --hard' }) }),
    codexItem({ type: 'local_shell_call', call_id: 'c_m2', action: { command: ['bash', '-lc', 'git reset --hard origin/main'], working_directory: repo } }),
    codexItem({
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'c_m3',
      input: `const r = await tools.exec_command(${JSON.stringify({ cmd: "echo '}' && git reset --hard HEAD", workdir: repo })});`,
    }),
  ]);

  // Cursor: no timestamp and no cwd, windowed by the file's mtime.
  const cursorRow = (command: string): unknown => ({
    role: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Shell', input: { command } }] },
  });
  jsonl(join(roots.cursor, 'widgets', 'agent-transcripts', 'abc', 'abc.jsonl'), [
    ...Array.from({ length: 9 }, () => cursorRow('ls')),
    cursorRow('git reset --hard'),
  ]);
  const stale = join(roots.cursor, 'widgets', 'agent-transcripts', 'old', 'old.jsonl');
  jsonl(stale, [cursorRow('git reset --hard')]);
  utimesSync(stale, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));

  return roots;
}

function resetHardObserving(): Rules.ActiveRules {
  arm([{ id: 'git-reset-hard', mode: 'observe' }]);
  const active = rules.activeRules(ORIGIN);
  return { command: active.command.filter((r) => r.id === 'git-reset-hard'), file: [], mcp: [] };
}

describe('harbor guardrail test', () => {
  it('reads the three agents, counts each call once, and keeps to its window', async () => {
    const roots = plantHistory();
    const replay = await guardrailTest.replayHistory(resetHardObserving(), 30, roots, NOW);

    // No OpenCode database in the scratch home: none read, and the report line is unchanged.
    expect(replay.files).toEqual({ claude: 3, codex: 1, cursor: 1, gemini: 0, opencode: 0 });
    expect(replay.rules).toHaveLength(1);
    expect(replay.rules[0]).toMatchObject({
      ruleId: 'git-reset-hard',
      mode: 'observe',
      family: 'command',
      matched: 7,
      total: 200,
      sessionsMatched: 3,
      sessions: 4,
    });
    // Five examples kept, of the seven; the count above is what proves the code-mode call.
    expect(replay.rules[0]?.examples).toHaveLength(5);
  });

  it('prints "would have stopped 7 of 200", says it sent nothing, and flags a rule drawn too wide', async () => {
    const roots = plantHistory();
    const replay = await guardrailTest.replayHistory(resetHardObserving(), 30, roots, NOW);
    const text = guardrailTest.renderGuardrailTest({ originUrl: ORIGIN, replay, unknownRule: null, share: { kind: 'not-asked' } });

    expect(text).toContain('git-reset-hard (observe): would have stopped 7 of 200 commands, in 3 of 4 sessions.');
    expect(text).toContain('Nothing was sent.');
    expect(text).toContain('It fires in most sessions.');
  });

  it('calls a rule too wide only while it observes, and only past half the sessions', () => {
    const base = { ruleId: 'r', guardrailId: null, family: 'command' as const, matched: 1, total: 10, examples: [] };
    expect(guardrailTest.tooWide({ ...base, mode: 'observe', sessionsMatched: 3, sessions: 4 })).toBe(true);
    expect(guardrailTest.tooWide({ ...base, mode: 'observe', sessionsMatched: 2, sessions: 4 })).toBe(false);
    expect(guardrailTest.tooWide({ ...base, mode: 'block', sessionsMatched: 4, sessions: 4 })).toBe(false);
    expect(guardrailTest.tooWide({ ...base, mode: 'observe', sessionsMatched: 0, sessions: 0 })).toBe(false);
  });

  it('shares the rule, the window and two counts, and nothing it read', async () => {
    const roots = plantHistory();
    arm([{ id: 'git-reset-hard', mode: 'observe' }]);
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      bodies.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ id: 'dry_1' }), { status: 201, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const result = await guardrailTest.runGuardrailTest({
      cwd: repo,
      rule: 'git-reset-hard',
      days: 30,
      share: true,
      endpoints: ENDPOINTS,
      roots,
      fetchImpl,
    });

    expect(result.share).toEqual({ kind: 'shared' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.url).toBe('https://api.test/v1/workspaces/ws_1/context/guardrails/dry-runs');
    expect(bodies[0]?.body).toEqual({ originUrl: REPO_ORIGIN, candidateKey: 'git-reset-hard', days: 30, matched: 7, total: 200 });
  });

  it('names a rule this repo does not carry, and reads nothing for it', async () => {
    arm([{ id: 'git-reset-hard', mode: 'observe' }]);
    const result = await guardrailTest.runGuardrailTest({
      cwd: repo,
      rule: 'no-such-rule',
      days: 30,
      share: false,
      endpoints: ENDPOINTS,
      roots: transcripts.transcriptRoots({}, home),
    });
    expect(result.unknownRule).toBe('no-such-rule');
    expect(guardrailTest.renderGuardrailTest(result)).toContain('This repo carries no rule named "no-such-rule"');
  });
});

describe('harbor check', () => {
  it('says outside a repo that guardrails follow a repo, not that there is nothing to bind', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'harbor-person-plain-'));
    try {
      const failed = await checkCommand.runCheck({ cwd: plain, command: 'ls' }).catch((err: unknown) => err);
      expect(failed).toBeInstanceOf(checkCommand.NoRepoToCheckError);
      expect((failed as Error).message).toContain('guardrails follow a repo, so none applies here');
      expect((failed as Error).message).not.toContain('nothing to bind');
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('answers with the words the agent would read, and the effect on this machine', async () => {
    arm([{ id: 'git-reset-hard', mode: 'block' }]);
    const result = await checkCommand.runCheck({ cwd: repo, command: 'git reset --hard HEAD~1' });
    expect(result.toolGuard).toBe(true);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ ruleId: 'git-reset-hard', mode: 'block', tooWide: null });
    expect(result.matches[0]?.reason).toContain('Blocked by the git-reset-hard guardrail');
    expect(checkCommand.renderCheck(result)).toContain('git-reset-hard (block): it is refused.');
  });

  it('says so when nothing matches', async () => {
    arm([{ id: 'git-reset-hard', mode: 'block' }]);
    const result = await checkCommand.runCheck({ cwd: repo, command: 'git status' });
    expect(result.matches).toEqual([]);
    expect(checkCommand.renderCheck(result)).toContain('No guardrail in this repo matches');
  });

  it('says a held rule asks on Claude Code and refuses with a code elsewhere', async () => {
    arm([{ id: 'git-reset-hard', mode: 'hold' }]);
    const text = checkCommand.renderCheck(await checkCommand.runCheck({ cwd: repo, command: 'git reset --hard' }));
    expect(text).toContain('git-reset-hard (hold): Claude Code pauses and asks');
    expect(text).toContain('It runs only if you approve it here.');
  });

  it('refuses an empty command', async () => {
    await expect(checkCommand.runCheck({ cwd: repo, command: '  ' })).rejects.toBeInstanceOf(checkCommand.NoCommandError);
  });

  it.each([
    [['check', 'git push --force'], 'git push --force'],
    [['check', 'git', 'push', '--force', '--json'], 'git push --force'],
    [['check', '--cwd', '/repo', 'git reset --hard'], 'git reset --hard'],
    [['--json', 'check', '--', 'git', 'push', '--json'], 'git push --json'],
  ])('reads the command in %j as %j', (argv, command) => {
    expect(cli.checkedCommand(argv, cli.parseArgs(argv).afterDashes)).toBe(command);
  });

  it('keeps a bare -- meaningless for every other verb, as it always was', () => {
    expect(cli.parseArgs(['--', 'doctor', '--json'])).toMatchObject({ verb: 'doctor', flags: { json: true }, afterDashes: null });
    expect(cli.parseArgs(['check', '--', 'git', 'push', '--force']).afterDashes).toEqual(['git', 'push', '--force']);
  });

  it('takes the reason for allow-once as a flag value', () => {
    expect(cli.parseArgs(['allow-once', 'K7Q2XM', '--because', 'release branch'])).toMatchObject({
      verb: 'allow-once',
      rest: ['K7Q2XM'],
      flags: { because: 'release branch' },
    });
  });
});

/** A refusal exactly as the hook leaves one, for the verbs that start from a code. */
function refused(): Rules.Refusal {
  const code = rules.allowOnce.refusalCode('git-reset-hard', 'git reset --hard HEAD~1');
  const entry = {
    code,
    ruleId: 'git-reset-hard',
    guardrailId: 'cg_1',
    mode: 'block' as const,
    targetClass: 'source',
    vendor: 'codex' as const,
    via: 'command' as const,
    subject: 'git reset --hard HEAD~1',
    originUrl: ORIGIN,
    at: new Date().toISOString(),
  };
  rules.allowOnce.noteRefusal(entry);
  return entry;
}

describe('harbor allow-once', () => {
  it('grants the refused call, with the reason, and shows the person what it lets through', () => {
    const refusal = refused();
    const result = allowOnceCommand.runAllowOnce({ code: refusal.code.toLowerCase(), because: '  scratch   commit ' });
    expect(result.grant).toMatchObject({ code: refusal.code, ruleId: 'git-reset-hard', reason: 'scratch commit' });
    const text = allowOnceCommand.renderAllowOnce(result);
    expect(text).toContain('git reset --hard HEAD~1');
    expect(text).toContain('for the next 10 minutes');
  });

  it.each([
    ['no code', '', 'why'],
    ['no reason', 'K7Q2XM', '   '],
    ['a code nothing refused', 'ZZZZZZ', 'why'],
  ])('refuses %s', (_label, code, because) => {
    expect(() => allowOnceCommand.runAllowOnce({ code, because })).toThrow(allowOnceCommand.AllowOnceError);
  });
});

describe('harbor dispute', () => {
  it('sends the rule, the bucket, the vendor and the reason, and never the command', () => {
    const refusal = refused();
    const body = disputeCommand.disputeBody(repo, refusal.code, 'the release branch\n takes this');
    expect(body).toEqual({
      originUrl: ORIGIN,
      candidateKey: 'git-reset-hard',
      guardrailId: 'cg_1',
      reason: 'the release branch takes this',
      mode: 'BLOCK',
      targetClass: 'source',
      vendor: 'codex',
    });
    expect(JSON.stringify(body)).not.toContain('HEAD~1');
  });

  it('leaves out a bucket the server would not accept, rather than lose the dispute', () => {
    const refusal = { ...refused(), code: 'BUCKET', targetClass: 'catastrophic' };
    rules.allowOnce.noteRefusal(refusal);
    expect(disputeCommand.disputeBody(repo, 'BUCKET', 'wrong')).not.toHaveProperty('targetClass');
  });

  it('takes a rule id this repo carries, for a rule that never refused anything here', () => {
    arm([{ id: 'git-reset-hard', mode: 'observe' }]);
    expect(disputeCommand.disputeBody(repo, 'git-reset-hard', 'too wide')).toEqual({
      originUrl: REPO_ORIGIN,
      candidateKey: 'git-reset-hard',
      reason: 'too wide',
      mode: 'OBSERVE',
    });
  });

  it('refuses an empty reason and a name it cannot place', () => {
    const refusal = refused();
    expect(() => disputeCommand.disputeBody(repo, refusal.code, '  ')).toThrow(disputeCommand.DisputeError);
    expect(() => disputeCommand.disputeBody(repo, 'nothing-here', 'why')).toThrow(/neither a refusal code/);
  });

  /** The route's reply, in the `{ success, data }` envelope the backend really sends. */
  function answering(notified: number, calls: string[] = []): typeof fetch {
    return (async (input: string | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ success: true, data: { id: 'd_1', guardrailId: 'cg_1', notified } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  }

  it('posts to the disputes route and reports whether anyone was told', async () => {
    const refusal = refused();
    const calls: string[] = [];
    const result = await disputeCommand.runDispute({
      cwd: repo,
      target: refusal.code,
      reason: 'wrong',
      endpoints: ENDPOINTS,
      fetchImpl: answering(2, calls),
    });
    expect(calls).toEqual(['https://api.test/v1/workspaces/ws_1/context/guardrails/disputes']);
    expect(result).toEqual({ ruleId: 'git-reset-hard', notified: true });
  });

});
