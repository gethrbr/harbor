import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  guardrailSyncUrl,
  syncGuardrails,
  toMachineRules,
  type RepoSpace,
  type SyncedGuardrail,
} from '../guardrail-sync.js';

// @ts-expect-error - a plain `.mjs` with no types, imported so the test reads the
// same file the hook does rather than a copy of its rules.
import { effectiveCandidates, loadRules } from '../../hooks/_guardrail.mjs';

const TOOL_HOOK = fileURLToPath(
  new URL('../../hooks/session-toolcontext.mjs', import.meta.url)
);

const ORIGIN = 'https://github.com/acme/repo';
const WORKSPACE = 'ws_1';

/**
 * The rule from the form, verbatim: the one a person would actually author first.
 * `git reset --hard` is not in `CANDIDATES`, so a machine that enforces it can only
 * have learnt it from the server.
 */
const RESET_HARD: SyncedGuardrail = {
  id: 'cguard1',
  title: 'This throws away every uncommitted change in the working tree.',
  mode: 'BLOCK',
  matcher: { id: 'git-reset-hard', program: 'git', argv: ['reset'], flags: ['--hard'] },
  remedy: {
    run: 'git stash push -u -m "before reset --hard"',
    does: 'Keeps the changes instead of destroying them. `git stash pop` puts them back.',
  },
  evidence: { fires: 7 },
};

let dir: string;
let repo: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-gsync-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-gsync-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** A `fetch` that answers the sync URL with `rows`, and 404s everything else. */
function serving(rows: readonly SyncedGuardrail[], status = 200): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    if (url !== guardrailSyncUrl('https://api.test/v1', WORKSPACE)) {
      return new Response('no', { status: 404 });
    }
    return new Response(JSON.stringify({ success: true, data: rows }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

function run(fetchImpl: typeof fetch) {
  return syncGuardrails({
    apiBase: 'https://api.test/v1',
    workspaceId: WORKSPACE,
    bearerToken: 'token',
    fetchImpl,
    dir,
  });
}

const syncedFile = () => join(dir, 'guardrails.synced.json');

describe('the server row becomes a rule the hook can read', () => {
  it('flattens the matcher and maps title to the sentence a refusal prints', () => {
    const { rules, dropped } = toMachineRules([RESET_HARD]);
    expect(dropped).toBe(0);
    expect(rules[0]).toMatchObject({
      id: 'git-reset-hard',
      program: 'git',
      argv: ['reset'],
      flags: ['--hard'],
      mode: 'block',
      why: RESET_HARD.title,
      seen: 7,
      guardrailId: 'cguard1',
    });
  });

  it('keeps an OBSERVE row, because that is the rung every rule starts on', () => {
    const watching = { ...RESET_HARD, mode: 'OBSERVE' } as unknown as SyncedGuardrail;
    const { rules, dropped } = toMachineRules([watching]);
    expect(dropped).toBe(0);
    expect(rules[0]).toMatchObject({ id: 'git-reset-hard', mode: 'observe' });
  });

  it('reports what can refuse and what is only watching as two numbers', async () => {
    const watching = { ...RESET_HARD, mode: 'OBSERVE', id: 'cguard2' } as unknown as SyncedGuardrail;
    const outcome = await run(serving([RESET_HARD, watching]));
    expect(outcome).toMatchObject({ kind: 'synced', armed: 1, watching: 1, dropped: 0 });
  });

  it('keeps a HOLD row as hold, and counts it as armed', async () => {
    const held = { ...RESET_HARD, mode: 'HOLD', id: 'cguard3' } as unknown as SyncedGuardrail;
    expect(toMachineRules([held]).rules[0]).toMatchObject({ id: 'git-reset-hard', mode: 'hold' });
    const outcome = await run(serving([held]));
    expect(outcome).toMatchObject({ kind: 'synced', armed: 1, watching: 0, dropped: 0 });
  });

  it('drops a row whose matcher could never match, and says how many', () => {
    const broken = [
      { ...RESET_HARD, matcher: { id: 'x', program: '' } },
      { ...RESET_HARD, matcher: { id: '', program: 'git' } },
    ] as unknown as SyncedGuardrail[];
    const { rules, dropped } = toMachineRules(broken);
    expect(rules).toEqual([]);
    expect(dropped).toBe(2);
  });

  it('writes a file the hook’s own loader accepts', async () => {
    const outcome = await run(serving([RESET_HARD]));
    expect(outcome).toMatchObject({ kind: 'synced', armed: 1, dropped: 0 });

    const parsed = JSON.parse(readFileSync(syncedFile(), 'utf8')) as {
      version: number;
      workspaceId: string;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.workspaceId).toBe(WORKSPACE);
    expect((loadRules as (p: string) => Array<{ id: string }>)(syncedFile())).toHaveLength(1);
  });
});

describe('a file rule reaches the machine too', () => {
  const FILE_ROW = {
    id: 'cguard2',
    title: 'Migrations are append-only once they have run.',
    mode: 'BLOCK' as const,
    matcher: {
      id: 'edit-applied-migration',
      tool: 'Edit' as const,
      pathGlob: ['**/migrations/*/migration.sql'],
    },
    remedy: { run: 'npx prisma migrate dev --name <change>', does: 'Adds a new one.' },
    evidence: { fires: 6 },
  };

  it('keeps a matcher with no program, because a file rule has none', () => {
    const { rules, dropped } = toMachineRules([FILE_ROW]);
    expect(dropped).toBe(0);
    expect(rules[0]).toMatchObject({
      id: 'edit-applied-migration',
      tool: 'Edit',
      pathGlob: ['**/migrations/*/migration.sql'],
      mode: 'block',
      seen: 6,
    });
  });

  it('still drops a matcher that carries no predicate of either family', () => {
    const { rules, dropped } = toMachineRules([
      { ...FILE_ROW, matcher: { id: 'nothing' } } as unknown as SyncedGuardrail,
    ]);
    expect(rules).toEqual([]);
    expect(dropped).toBe(1);
  });

  /** The third family, an MCP tool call, by `mcpTool`. */
  it('keeps an MCP rule, which carries neither program nor pathGlob', () => {
    const { rules, dropped } = toMachineRules([
      {
        ...FILE_ROW,
        matcher: { id: 'mcp-sql-write', mcpTool: 'execute_sql', writesSql: true },
      } as unknown as SyncedGuardrail,
    ]);
    expect(dropped).toBe(0);
    expect(rules[0]).toMatchObject({ id: 'mcp-sql-write', mcpTool: 'execute_sql', writesSql: true });
  });

  it('drops an MCP rule that also carries a command predicate', () => {
    const { rules, dropped } = toMachineRules([
      {
        ...FILE_ROW,
        matcher: { id: 'two-families', mcpTool: 'merge_pull_request', program: 'gh' },
      } as unknown as SyncedGuardrail,
    ]);
    expect(rules).toEqual([]);
    expect(dropped).toBe(1);
  });
});

describe('what a failed fetch is allowed to change, which is nothing', () => {
  it.each([
    ['a backend that predates the endpoint', 404, 'unsupported'],
    ['a backend that is down', 500, 'error'],
  ])('%s leaves the rules already on the machine alone', async (_name, status, kind) => {
    await run(serving([RESET_HARD]));
    const before = readFileSync(syncedFile(), 'utf8');

    const failing = (async () => new Response('no', { status })) as unknown as typeof fetch;
    expect(await run(failing)).toMatchObject({ kind });
    expect(readFileSync(syncedFile(), 'utf8')).toBe(before);
  });

  it('writes the empty set, because that is how a demotion reaches the machine', async () => {
    await run(serving([RESET_HARD]));
    expect(await run(serving([]))).toMatchObject({ kind: 'synced', armed: 0 });
    expect((loadRules as (p: string) => unknown[])(syncedFile())).toEqual([]);
  });
});

describe('the machine still judges what the server sends', () => {
  it('arms a synced block that has no remedy, because the workspace said so', () => {
    const { rules } = toMachineRules([{ ...RESET_HARD, remedy: null }]);
    const merged = (
      effectiveCandidates as (c: unknown[], r: unknown[]) => Array<{ id: string; mode: string }>
    )([], rules);
    expect(merged.find((c) => c.id === 'git-reset-hard')?.mode).toBe('block');
  });

  it('drops a WARN row instead of promoting it to block', () => {
    const legacy = { ...RESET_HARD, mode: 'WARN' } as unknown as (typeof RESET_HARD);
    const { rules, dropped } = toMachineRules([legacy]);

    expect(dropped).toBe(1);
    expect(rules).toHaveLength(0);
  });

  it('keeps a block that carries one', () => {
    const { rules } = toMachineRules([RESET_HARD]);
    const merged = (
      effectiveCandidates as (c: unknown[], r: unknown[]) => Array<{ id: string; mode: string }>
    )([], rules);
    expect(merged.find((c) => c.id === 'git-reset-hard')?.mode).toBe('block');
  });

});

describe('a rule that was only ever a row in the database refuses a command', () => {
  function bash(command: string): { stdout: string; status: number | null } {
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 's1',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, HARBOR_HOME: dir },
    });
    return { stdout: result.stdout ?? '', status: result.status };
  }

  beforeEach(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://api.test/v1', origins: [ORIGIN], toolGuard: true })
    );
    await run(serving([RESET_HARD]));
    expect(existsSync(syncedFile())).toBe(true);
  });

  it('denies it, and hands back the remedy the author wrote', () => {
    const { stdout, status } = bash('git reset --hard origin/master');
    expect(status).toBe(0); // a hook that exits non-zero is a broken session
    const emitted = JSON.parse(stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(emitted.hookSpecificOutput.permissionDecision).toBe('deny');
    const reason = emitted.hookSpecificOutput.permissionDecisionReason;
    // What the command DOES, then what to run instead, then who said so.
    expect(reason).toContain('throws away every uncommitted change');
    expect(reason).toContain('git stash push -u');
    expect(reason).toContain('Blocked by the git-reset-hard guardrail.');
    expect(reason).not.toContain('real invocation');
  });

  it.each(['git reset --soft HEAD~1', 'git status', 'git reset'])(
    'says nothing about %j',
    (command) => {
      expect(bash(command).stdout.trim()).toBe('');
    }
  );

  it.each([
    'cd packages/cli && git reset --hard',
    'git status && git reset --hard origin/master',
    'bash -c "git reset --hard"',
    'sudo env FOO=1 git reset --hard',
  ])('refuses %j, however it is spelled', (command) => {
    const emitted = JSON.parse(bash(command).stdout) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    expect(emitted.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('stops enforcing when the person turns it off in their own file', () => {
    expect(bash('git reset --hard').stdout.trim()).not.toBe('');
    writeFileSync(
      join(dir, 'guardrails.json'),
      JSON.stringify({ rules: [{ id: 'git-reset-hard', mode: 'observe' }] })
    );
    expect(bash('git reset --hard').stdout.trim()).toBe('');
  });

  it('merges a one-line local override onto the synced rule rather than replacing it', () => {
    writeFileSync(
      join(dir, 'guardrails.json'),
      JSON.stringify({
        rules: [{ id: 'git-reset-hard', mode: 'block', why: 'Ask the release owner first.' }],
      })
    );
    const emitted = JSON.parse(bash('git reset --hard').stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(emitted.hookSpecificOutput.permissionDecision).toBe('deny');
    const reason = emitted.hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain('Ask the release owner first.');
    // The remedy came from the synced row, which is the field the bug ate.
    expect(reason).toContain('git stash push -u');
  });
});

describe('a Space guardrail refuses only in a repo bound to that Space', () => {
  const ORIGIN_A = 'https://github.com/acme/deploys';
  const ORIGIN_B = 'https://github.com/acme/marketing-site';
  const ORIGIN_C = 'https://github.com/acme/scratch';

  /** Filed in Space A by "Enforce this", armed, with the remedy a person typed. */
  const DEPLOY_PROD: SyncedGuardrail = {
    id: 'cguard_space',
    title: 'Deploys go through staging first.',
    mode: 'BLOCK',
    matcher: { id: 'journey-deploy-prod', program: 'journey-deploy', argv: ['prod'] },
    remedy: { run: 'journey-deploy staging', does: 'Ships it where somebody can look first.' },
    spaceId: 'space_a',
    evidence: null,
  };

  const repos: Record<'a' | 'b' | 'c', string> = { a: '', b: '', c: '' };

  async function gitRepo(origin: string): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), 'harbor-gsync-space-'));
    execFileSync('git', ['init', '-q'], { cwd: path });
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: path });
    return path;
  }

  /** The sync route as a Space-scoped server answers `?spaces=1`. */
  function servingSpaces(
    rows: readonly SyncedGuardrail[],
    repoSpaces: readonly RepoSpace[] | undefined
  ): typeof fetch {
    return (async (input: string | URL) => {
      if (String(input) !== guardrailSyncUrl('https://api.test/v1', WORKSPACE)) {
        return new Response('no', { status: 404 });
      }
      return new Response(
        JSON.stringify({ success: true, data: rows, ...(repoSpaces ? { repoSpaces } : {}) }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
  }

  function decision(repoDir: string, command: string): string {
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 's-space',
        cwd: repoDir,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, HARBOR_HOME: dir },
    });
    expect(result.status).toBe(0);
    const out = (result.stdout ?? '').trim();
    if (out === '') return 'allow';
    const emitted = JSON.parse(out) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    return emitted.hookSpecificOutput.permissionDecision;
  }

  beforeEach(async () => {
    repos.a = await gitRepo(ORIGIN_A);
    repos.b = await gitRepo(ORIGIN_B);
    repos.c = await gitRepo(ORIGIN_C);
    writeFileSync(
      join(dir, 'synced-origins.json'),
      JSON.stringify({
        apiBase: 'https://api.test/v1',
        origins: [ORIGIN_A, ORIGIN_B, ORIGIN_C],
        toolGuard: true,
      })
    );
  });

  afterEach(async () => {
    for (const path of Object.values(repos)) await rm(path, { recursive: true, force: true });
  });

  it('asks the server for Space rules on every sync route', () => {
    expect(guardrailSyncUrl('https://api.test/v1', WORKSPACE)).toMatch(/\?spaces=1$/);
  });

  it('keeps a Space rule out of `rules`, so a 0.5.11 or older hook never reads it', async () => {
    const { rules, spaceRules } = toMachineRules([RESET_HARD, DEPLOY_PROD]);
    expect(rules.map((r) => r.id)).toEqual(['git-reset-hard']);
    expect(rules[0]).not.toHaveProperty('spaceId');
    expect(spaceRules).toEqual([
      expect.objectContaining({ id: 'journey-deploy-prod', spaceId: 'space_a', mode: 'block' }),
    ]);

    await run(
      servingSpaces(
        [RESET_HARD, DEPLOY_PROD],
        // The scp form on purpose: the map is keyed by the normalised origin.
        [{ originUrl: 'git@github.com:acme/deploys.git', spaceId: 'space_a' }]
      )
    );
    const parsed = JSON.parse(readFileSync(syncedFile(), 'utf8')) as {
      version: number;
      repoSpaces: Record<string, string>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.repoSpaces).toEqual({ [ORIGIN_A]: 'space_a' });
    // What an older hook loads from this file: the workspace's rule alone.
    expect(
      (loadRules as (p: string) => Array<{ id: string }>)(syncedFile()).map((r) => r.id)
    ).toEqual(['git-reset-hard']);
  });

  it('refuses in the Space it was filed in, and nowhere else', async () => {
    await run(
      servingSpaces(
        [RESET_HARD, DEPLOY_PROD],
        [
          { originUrl: ORIGIN_A, spaceId: 'space_a' },
          { originUrl: ORIGIN_B, spaceId: 'space_b' },
        ]
      )
    );

    // Bound to the rule's Space: refused, however it is spelled.
    expect(decision(repos.a, 'journey-deploy prod')).toBe('deny');
    expect(decision(repos.a, 'cd . && journey-deploy prod')).toBe('deny');
    // Another Space's repo, and a repo bound to none: the Space rule is not here.
    expect(decision(repos.b, 'journey-deploy prod')).toBe('allow');
    expect(decision(repos.c, 'journey-deploy prod')).toBe('allow');
    // The positive control, in every repo: the workspace's rule still refuses.
    for (const repoDir of [repos.a, repos.b, repos.c]) {
      expect(decision(repoDir, 'git reset --hard')).toBe('deny');
    }
  });

  it('scopes a rule from a server before 0.7.0, which says projectId', async () => {
    const { spaceId: _new, ...rest } = DEPLOY_PROD;
    const old = { ...rest, projectId: 'space_a' } as SyncedGuardrail;
    const oldMap = [
      { originUrl: ORIGIN_A, projectId: 'space_a' },
      { originUrl: ORIGIN_B, projectId: 'space_b' },
    ] as unknown as RepoSpace[];
    await run(servingSpaces([RESET_HARD, old], oldMap));

    const parsed = JSON.parse(readFileSync(syncedFile(), 'utf8')) as {
      spaceRules: Array<Record<string, unknown>>;
      repoSpaces: Record<string, string>;
    };
    // Written under the new name, whatever the server called it.
    expect(parsed.spaceRules[0]).toMatchObject({ id: 'journey-deploy-prod', spaceId: 'space_a' });
    expect(parsed.spaceRules[0]).not.toHaveProperty('projectId');
    expect(parsed.repoSpaces).toEqual({ [ORIGIN_A]: 'space_a', [ORIGIN_B]: 'space_b' });
    expect(decision(repos.a, 'journey-deploy prod')).toBe('deny');
    expect(decision(repos.b, 'journey-deploy prod')).toBe('allow');
  });

  it('reads a synced file written before 0.7.0, its Space rules under projectId', async () => {
    await run(
      servingSpaces([RESET_HARD, DEPLOY_PROD], [
        { originUrl: ORIGIN_A, spaceId: 'space_a' },
        { originUrl: ORIGIN_B, spaceId: 'space_b' },
      ])
    );
    // The file as a 0.6.x CLI left it on disk: same rules, the Space under its old name.
    const body = JSON.parse(readFileSync(syncedFile(), 'utf8')) as {
      spaceRules: Array<Record<string, unknown>>;
      rulesDigest?: string;
    };
    body.spaceRules = body.spaceRules.map(({ spaceId, ...rule }) => ({ ...rule, projectId: spaceId }));
    delete body.rulesDigest;
    writeFileSync(syncedFile(), JSON.stringify(body));

    expect(decision(repos.a, 'journey-deploy prod')).toBe('deny');
    expect(decision(repos.b, 'journey-deploy prod')).toBe('allow');
    expect(decision(repos.c, 'journey-deploy prod')).toBe('allow');
  });

  it('refuses nowhere when the server sent no repo map, as an older one does', async () => {
    await run(servingSpaces([RESET_HARD, DEPLOY_PROD], undefined));

    for (const repoDir of [repos.a, repos.b, repos.c]) {
      expect(decision(repoDir, 'journey-deploy prod')).toBe('allow');
      expect(decision(repoDir, 'git reset --hard')).toBe('deny');
    }
  });

  it('arms a built-in only in the Space that armed it', async () => {
    const reset: SyncedGuardrail = {
      id: 'cguard_builtin',
      title: 'This wipes the seed data.',
      mode: 'BLOCK',
      matcher: { id: 'prisma-migrate-reset', program: 'prisma', argv: ['migrate', 'reset'] },
      remedy: { run: 'npx prisma migrate dev', does: 'Applies migrations without wiping data.' },
      spaceId: 'space_a',
      evidence: null,
    };
    await run(
      servingSpaces([reset], [
        { originUrl: ORIGIN_A, spaceId: 'space_a' },
        { originUrl: ORIGIN_B, spaceId: 'space_b' },
      ])
    );

    expect(decision(repos.a, 'npx prisma migrate reset')).toBe('deny');
    expect(decision(repos.b, 'npx prisma migrate reset')).toBe('allow');
  });
});
