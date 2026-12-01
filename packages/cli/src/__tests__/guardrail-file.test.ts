import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported so the tests exercise the
// FILE the hook loads rather than a re-typed copy of it.
// prettier-ignore
import { FILE_CANDIDATES, effectiveFileCandidates, fileCandidatesFor, globMatches, normaliseTool } from '../../hooks/_file-guardrail.mjs';
// @ts-expect-error - same, for the command family the routing test needs.
// prettier-ignore
import { effectiveCandidates } from '../../hooks/_guardrail.mjs';

const TOOL_HOOK = fileURLToPath(
  new URL('../../hooks/session-toolcontext.mjs', import.meta.url)
);
const ORIGIN = 'https://github.com/acme/repo';

type Candidate = { id: string; mode?: string };
const idsFor = (tool: string, path: string): string[] =>
  (
    fileCandidatesFor as (c: { tool: string | null; path: string }) => Candidate[]
  )({ tool: normaliseTool(tool), path }).map((c) => c.id);

/**
 * The fastest of 3 runs in ms: a pause on a busy CI runner is not the code's
 * cost. A single run against a tight budget failed CI on unrelated PRs.
 */
function bestOfThree(run: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe('no built-in file candidate enforces by default', () => {
  it('every built-in file candidate is observe', () => {
    for (const c of FILE_CANDIDATES as Candidate[]) {
      expect([undefined, 'observe']).toContain(c.mode);
    }
  });
});

describe('the glob vocabulary this matcher reads', () => {
  it.each([
    ['**/migrations/*/migration.sql', '/a/b/prisma/migrations/2026_x/migration.sql', true],
    // `*` does not cross a separator, so a nested directory is not a match.
    ['**/migrations/*/migration.sql', '/a/migrations/2026_x/nested/migration.sql', false],
    // `**/` matches zero leading segments as well as many.
    ['**/.env', '.env', true],
    ['**/.env', '/srv/app/.env', true],
    ['**/.env', '/srv/app/.env.example', false],
    // A dot is a literal, never "any character".
    ['**/.env', '/srv/app/xenv', false],
  ])('%s vs %s', (glob, path, expected) => {
    expect((globMatches as (g: string, p: string) => boolean)(glob, path)).toBe(expected);
  });
});

describe('a glob cannot hang the PreToolUse path', () => {
  const glob = (g: string): { test: (path: string) => boolean } => ({
    test: (path) => (globMatches as (g: string, p: string) => boolean)(g, path),
  });
  /** An unremarkable deep path: the victim is ordinary work, not a crafted input. */
  const PATH = `${'a/'.repeat(22)}b`;

  it.each([
    ['13 recursive segments', `${'**/'.repeat(13)}x`],
    ['20 recursive segments', `${'**/'.repeat(20)}x`],
    ['66 of them, the most a 200-char pattern holds', `${'**/'.repeat(66)}x`],
    ['60 single-star wildcards', '*a'.repeat(60)],
  ])('%s', (_label, pattern) => {
    expect(bestOfThree(() => glob(pattern).test(PATH))).toBeLessThan(300);
  });

  it.each([
    ['**/x', '**/**/x'],
    ['**/x', '**/**/**/x'],
    ['**/.env', '**/**/.env'],
  ])('%s and %s match exactly the same paths', (one, many) => {
    for (const path of ['x', 'a/x', 'a/b/x', '/a/b/c/x', '.env', 'a/.env', 'y']) {
      expect(glob(many).test(path)).toBe(glob(one).test(path));
    }
  });

  it('a pattern with many wildcards that cannot collapse answers correctly', () => {
    // 11 wildcards that CANNOT collapse: literals separate them.
    const many = glob(`${'*a'.repeat(11)}*`);
    expect(many.test('a'.repeat(11))).toBe(true);
    expect(many.test(`${'a'.repeat(11)}b`)).toBe(true);
    expect(many.test('a'.repeat(10))).toBe(false);
    expect(many.test(PATH)).toBe(false);
  });

  it('a glob past 1,000 characters matches nothing at all', () => {
    // 1,000 characters, then 1,001.
    expect(glob(`${'a'.repeat(999)}*`).test('a'.repeat(1000))).toBe(true);
    expect(glob(`${'a'.repeat(1000)}*`).test('a'.repeat(1000))).toBe(false);
  });

  /** A collapsed RUN of recursive segments still answers correctly. */
  it('a long run of recursive segments still matches', () => {
    expect(glob(`${'**/'.repeat(13)}x`).test('a/b/x')).toBe(true);
    expect(glob(`${'**/'.repeat(13)}x`).test('a/b/y')).toBe(false);
  });
});

describe('what the candidates actually catch', () => {
  const MIGRATION = '/w/packages/backend/prisma/migrations/20260905_x/migration.sql';

  it('separates creating a migration from editing one', () => {
    expect(idsFor('Edit', MIGRATION)).toEqual(['edit-applied-migration']);
    expect(idsFor('Write', MIGRATION)).toEqual([]);
  });

  it('leaves the example files alone', () => {
    expect(idsFor('Write', '/w/packages/backend/.env')).toEqual(['write-dotenv']);
    expect(idsFor('Write', '/w/packages/backend/.env.example')).toEqual([]);
  });

  it('catches a workflow with either tool, and either extension', () => {
    expect(idsFor('Edit', '/w/.github/workflows/ci.yml')).toEqual(['edit-ci-workflow']);
    expect(idsFor('Write', '/w/.github/workflows/ci.yaml')).toEqual(['edit-ci-workflow']);
  });

  it.each([
    ['Edit', '/w/packages/backend/prisma/schema.prisma'],
    ['Edit', '/w/packages/backend/src/app.ts'],
    ['Write', '/w/packages/cli/README.md'],
  ])('says nothing about %s %s', (tool, path) => {
    expect(idsFor(tool, path)).toEqual([]);
  });

  it('gives a rule carrying both predicates to neither family', () => {
    const mixed = [
      { id: 'mixed', program: 'git', pathGlob: ['**/a.ts'], mode: 'block', remedy: { run: 'x', does: 'y' } },
    ];
    expect(
      (effectiveFileCandidates as (c: unknown[], r: unknown[]) => Candidate[])([], mixed)
    ).toEqual([]);
    expect(
      (effectiveCandidates as (c: unknown[], r: unknown[]) => Candidate[])([], mixed)
    ).toEqual([]);
  });

  /** A rule with no predicate at all would match every write anybody ever makes. */
  it('refuses a rule that constrains nothing', () => {
    expect(
      (fileCandidatesFor as (c: unknown, l: unknown[]) => Candidate[])(
        { tool: 'Edit', path: '/w/anything.ts' },
        [{ id: 'catch-all' }]
      )
    ).toEqual([]);
  });
});

describe('a file rule reads its mode exactly as a command rule does', () => {
  const RULE = {
    id: 'block-migrations',
    pathGlob: ['**/migrations/*/migration.sql'],
    mode: 'block',
    why: 'Migrations are append-only.',
  };

  it('arms a block with no remedy, the same as the command family', () => {
    const merged = (
      effectiveFileCandidates as (c: unknown[], r: unknown[]) => Candidate[]
    )([], [RULE]);
    expect(merged.find((c) => c.id === 'block-migrations')?.mode).toBe('block');
  });

  it('keeps a block that carries one', () => {
    const merged = (
      effectiveFileCandidates as (c: unknown[], r: unknown[]) => Candidate[]
    )([], [{ ...RULE, remedy: { run: 'npx prisma migrate dev', does: 'A new one.' } }]);
    expect(merged.find((c) => c.id === 'block-migrations')?.mode).toBe('block');
  });
});

describe('the file arm, in a real node', () => {
  let dir: string;
  let repo: string;
  let migration: string;

  const bash = (
    toolName: string,
    toolInput: Record<string, unknown>
  ): { stdout: string; status: number | null } => {
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 's1',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_input: toolInput,
      }),
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, HARBOR_HOME: dir },
    });
    return { stdout: result.stdout ?? '', status: result.status };
  };

  const fires = (): Array<Record<string, unknown>> => {
    const path = join(dir, 'guardrail-fires.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'harbor-gfile-'));
    repo = await mkdtemp(join(tmpdir(), 'harbor-gfile-repo-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
    migration = join(repo, 'prisma', 'migrations', '20260905_x', 'migration.sql');
    mkdirSync(join(repo, 'prisma', 'migrations', '20260905_x'), { recursive: true });
    writeFileSync(migration, 'ALTER TABLE t ADD COLUMN c TEXT;\n');
    writeFileSync(
      join(dir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://api.test/v1', origins: [ORIGIN], toolGuard: true })
    );
    // The workspace turned every file built-in on, watching: these tests are about what a
    // turned-on candidate catches. A built-in no rule names counts nothing (below).
    writeFileSync(
      join(dir, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        rules: FILE_CANDIDATES.map((c: { id: string }) => ({ id: c.id, mode: 'observe' })),
      })
    );
  });

  it('counts nothing when no rule turned a file built-in on', () => {
    rmSync(join(dir, 'guardrails.synced.json'));
    const { stdout, status } = bash('Edit', {
      file_path: migration,
      old_string: 'TEXT',
      new_string: 'INTEGER',
    });
    expect(stdout.trim()).toBe('');
    expect(status).toBe(0);
    expect(fires()).toEqual([]);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  it('counts an edit to an applied migration and stays silent', () => {
    const { stdout, status } = bash('Edit', {
      file_path: migration,
      old_string: 'TEXT',
      new_string: 'INTEGER',
    });
    expect(stdout.trim()).toBe('');
    expect(status).toBe(0);
    expect(fires()).toHaveLength(1);
    expect(fires()[0]).toMatchObject({
      candidate: 'edit-applied-migration',
      mode: 'observe',
      program: 'Edit',
      argv: [migration],
      via: 'file',
    });
  });

  it('does not count creating one', () => {
    bash('Write', { file_path: migration, content: 'SELECT 1;' });
    expect(fires()).toEqual([]);
  });

  it('does not count an ordinary source edit', () => {
    bash('Edit', {
      file_path: join(repo, 'src', 'app.ts'),
      old_string: 'a',
      new_string: 'b',
    });
    expect(fires()).toEqual([]);
  });

  it('refuses when someone promotes a file rule, and hands back its remedy', () => {
    writeFileSync(
      join(dir, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'edit-applied-migration',
            mode: 'block',
            remedy: {
              run: 'npx prisma migrate dev --name <describe_the_change>',
              does: 'Adds a new migration instead of rewriting one that already ran.',
            },
          },
        ],
      })
    );
    const emitted = JSON.parse(
      bash('Edit', { file_path: migration, old_string: 'TEXT', new_string: 'INTEGER' }).stdout
    ) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(emitted.hookSpecificOutput.permissionDecision).toBe('deny');
    const reason = emitted.hookSpecificOutput.permissionDecisionReason;
    // The consequence sentence comes from the built-in candidate, the remedy from the
    // promotion. That is the field-wise merge `allRules` does, exercised end to end.
    expect(reason).toContain('changes its checksum');
    expect(reason).toContain('npx prisma migrate dev');
  });

  describe('a glob that names no place of its own is read from the repo root', () => {
    const armSecrets = (): void => {
      writeFileSync(
        join(dir, 'guardrails.synced.json'),
        JSON.stringify({
          version: 1,
          rules: [{ id: 'secrets-write', tool: 'Write', pathGlob: ['secrets/**'], notPathGlob: ['secrets/README.md'], mode: 'block' }],
        })
      );
    };
    const decision = (filePath: string, cwd: string = repo): string => {
      const result = spawnSync(process.execPath, [TOOL_HOOK], {
        input: JSON.stringify({
          session_id: 's1',
          cwd,
          hook_event_name: 'PreToolUse',
          tool_name: 'Write',
          tool_input: { file_path: filePath, content: 'x' },
        }),
        encoding: 'utf8',
        env: { ...process.env, HOME: dir, HARBOR_HOME: dir },
      });
      const out = (result.stdout ?? '').trim();
      if (out === '') return 'allow';
      return (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
    };

    it('refuses a write under it, given absolute or relative', () => {
      armSecrets();
      expect(decision(join(repo, 'secrets', 'prod.env'))).toBe('deny');
      expect(decision('secrets/prod.env')).toBe('deny');
    });

    it('refuses it from a folder deeper in the repo', () => {
      armSecrets();
      mkdirSync(join(repo, 'src'), { recursive: true });
      expect(decision(join(repo, 'secrets', 'prod.env'), join(repo, 'src'))).toBe('deny');
    });

    it('does not reach a folder of the same name lower down, or the notPathGlob', () => {
      armSecrets();
      expect(decision(join(repo, 'src', 'secrets', 'prod.env'))).toBe('allow');
      expect(decision(join(repo, 'secrets', 'README.md'))).toBe('allow');
    });

    it('does not reach a file outside the repo', () => {
      armSecrets();
      // Not `dir`: that is the Harbor home, which self-protection guards on its own.
      expect(decision(join(tmpdir(), 'harbor-gfile-elsewhere', 'secrets', 'prod.env'))).toBe('allow');
    });
  });

  it('stays silent with a promoted rule when toolGuard is off', () => {
    writeFileSync(
      join(dir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://api.test/v1', origins: [ORIGIN], toolGuard: false })
    );
    writeFileSync(
      join(dir, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'edit-applied-migration',
            mode: 'block',
            remedy: { run: 'npx prisma migrate dev', does: 'A new one.' },
          },
        ],
      })
    );
    expect(bash('Edit', { file_path: migration, old_string: 'a', new_string: 'b' }).stdout.trim()).toBe('');
    expect(fires()).toHaveLength(1);
  });
});
