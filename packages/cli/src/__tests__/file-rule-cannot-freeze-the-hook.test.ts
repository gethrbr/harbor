import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported so the tests exercise the
// FILE the hook loads rather than a re-typed copy of it.
import { fileMatches } from '../../hooks/_file-guardrail.mjs';

const FILE_GUARDRAIL = new URL('../../hooks/_file-guardrail.mjs', import.meta.url).href;
const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';

/** A 31-character pattern with ten wildcards, the worst case for a backtracking matcher. */
const ATTACK = '**?**?**?**?**?**?**?**?**?**?Q';
/** An ordinary deep path, exactly 4,096 characters. */
const LONG_PATH = '/abcdefg'.repeat(512);

const matches = (glob: string, path: string): boolean =>
  (fileMatches as (c: unknown, call: unknown) => boolean)(
    { id: 'probe', pathGlob: [glob] },
    { tool: 'Edit', path }
  );

/**
 * Time one match in a child `node`, killed at `limitMs`. A backtracking matcher does not
 * return on these inputs at all, so in-process it would hang the suite rather than
 * fail it.
 */
function timedMatch(glob: string, path: string, limitMs = 3000): { ms: number; matched: boolean } | null {
  const script = `
    import { fileMatches } from ${JSON.stringify(FILE_GUARDRAIL)};
    const [glob, path] = JSON.parse(process.argv[1]);
    const started = performance.now();
    const matched = fileMatches({ id: 'probe', pathGlob: [glob] }, { tool: 'Edit', path });
    console.log(JSON.stringify({ ms: performance.now() - started, matched }));
  `;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify([glob, path])],
    { encoding: 'utf8', timeout: limitMs }
  );
  if (result.status !== 0) return null;
  return JSON.parse(result.stdout) as { ms: number; matched: boolean };
}

describe('a glob is matched in linear time', () => {
  it('the attack pattern answers in under 50 ms on a 4,096-character path', () => {
    expect(LONG_PATH).toHaveLength(4096);
    const missed = timedMatch(ATTACK, LONG_PATH);
    expect(missed).not.toBeNull();
    expect(missed?.matched).toBe(false);
    expect(missed?.ms).toBeLessThan(50);

    const hit = timedMatch(ATTACK, `${LONG_PATH.slice(0, -1)}Q`);
    expect(hit?.matched).toBe(true);
    expect(hit?.ms).toBeLessThan(50);
  });

  it.each([
    ['twenty recursive groups between letters', `${'**a'.repeat(20)}Q`],
    ['twenty recursive segments between letters', `${'**/a'.repeat(20)}Q`],
    ['a 200-character pattern of question marks and stars', '*?'.repeat(100)],
  ])('%s answers in under 50 ms on the same path', (_label, glob) => {
    const result = timedMatch(glob, LONG_PATH);
    expect(result).not.toBeNull();
    expect(result?.ms).toBeLessThan(50);
  });
});

/**
 * A plain glob-to-RegExp compile, as the reference for what a glob means. It
 * backtracks, so it only ever runs here on inputs too small to backtrack.
 */
function referenceRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
          while (glob[i + 1] === '*' && glob[i + 2] === '*' && glob[i + 3] === '/') i += 3;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (c === '?') {
      out += '[^/]';
      continue;
    }
    out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** A small deterministic generator, so a failure names a reproducible pair. */
function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe('the matcher means what the reference regular expression means', () => {
  it('agrees with the reference on 20,000 small globs and paths', () => {
    const random = lcg(74);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const GLOB_TOKENS = ['a', 'b', '.', '/', '*', '**', '**/', '?'] as const;
    const PATH_CHARS = ['a', 'b', '.', '/'] as const;

    const disagreements: string[] = [];
    for (let n = 0; n < 20000; n++) {
      const glob = Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(GLOB_TOKENS)).join('');
      // Never empty: `fileMatches` refuses an empty path before any glob is read.
      const path = Array.from({ length: 1 + Math.floor(random() * 8) }, () => pick(PATH_CHARS)).join('');
      if (matches(glob, path) !== referenceRegExp(glob).test(path)) {
        disagreements.push(`${JSON.stringify(glob)} vs ${JSON.stringify(path)}`);
      }
    }
    expect(disagreements.slice(0, 10)).toEqual([]);
  });

  it.each([
    ['**/migrations/*/migration.sql', '/a/b/prisma/migrations/2026_x/migration.sql', true],
    ['**/migrations/*/migration.sql', '/a/migrations/2026_x/nested/migration.sql', false],
    ['**/.env', '.env', true],
    ['**/.env', '/srv/app/.env', true],
    ['**/.env', '/srv/app/.env.example', false],
    ['**/.env.*', '/srv/app/.env.local', true],
    ['**/.github/workflows/*.yml', '/w/.github/workflows/ci.yml', true],
  ])('%s vs %s is %s', (glob, path, expected) => {
    expect(matches(glob, path)).toBe(expected);
  });

  /**
   * The one place the meaning differs from the reference, on purpose: the reference's
   * `.` stops at a line break, so its recursive segment does not cross a directory
   * whose name holds one.
   */
  it('a recursive segment crosses a directory whose name holds a line break', () => {
    expect(matches('**/.env', '/srv/odd\nname/.env')).toBe(true);
  });
});

/** A rule file with a block rule and the attack rule watching every write. */
const RULES = {
  version: 1,
  rules: [
    {
      id: 'block-dotenv',
      pathGlob: ['**/.env'],
      mode: 'block',
      why: 'A value the project needs belongs in its shared environment.',
    },
    { id: 'watch-everything', pathGlob: [ATTACK], mode: 'observe' },
  ],
};

describe('a block rule still refuses with the attack rule present', () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'harbor-74-'));
    repo = await mkdtemp(join(tmpdir(), 'harbor-74-repo-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
    writeFileSync(
      join(dir, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://api.test/v1', origins: [ORIGIN], toolGuard: true })
    );
    writeFileSync(join(dir, 'guardrails.synced.json'), JSON.stringify(RULES));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  it('denies a .env write inside Claude Code\'s 5-second limit', () => {
    const target = join(repo, 'packages', 'backend', 'config', 'local', '.env');
    const started = performance.now();
    const result = spawnSync(process.execPath, [TOOL_HOOK], {
      input: JSON.stringify({
        session_id: 's74',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: target, content: 'SECRET=1\n' },
      }),
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, HOME: dir, HARBOR_HOME: dir },
    });
    const elapsed = performance.now() - started;

    expect(result.signal).toBeNull();
    expect(elapsed).toBeLessThan(5000);
    const emitted = JSON.parse(result.stdout) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    expect(emitted.hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('the observe rules are matched after the decision', () => {
  let home: string;

  type Observed = {
    blocking: { id: string } | null;
    countObserved?: () => void;
  };
  type Module = {
    observeFileWrite: (
      tool: string,
      path: string,
      cwd: string,
      sessionId: string,
      originUrl: string,
      options: { record?: boolean; allowOnce?: boolean }
    ) => Observed;
  };

  const fires = (): string[] => {
    const path = join(home, 'guardrail-fires.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { candidate: string }).candidate);
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-74-order-'));
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'guardrails.synced.json'),
      JSON.stringify({
        version: 1,
        rules: [
          RULES.rules[0],
          { id: 'watch-dotenv', pathGlob: ['**/.env'], mode: 'observe' },
        ],
      })
    );
    vi.stubEnv('HARBOR_HOME', home);
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('decides from the block rule alone, and counts the observe rule when asked', async () => {
    // @ts-expect-error - a plain `.mjs` with no types; `Module` above is its shape.
    const { observeFileWrite } = (await import('../../hooks/_file-guardrail.mjs')) as Module;

    const observed = observeFileWrite('Write', '/w/app/.env', '/w', 's74', ORIGIN, {
      record: true,
      allowOnce: true,
    });
    expect(observed.blocking?.id).toBe('block-dotenv');
    expect(fires()).toEqual(['block-dotenv']);

    expect(typeof observed.countObserved).toBe('function');
    observed.countObserved?.();
    expect(fires()).toEqual(['block-dotenv', 'watch-dotenv']);
  });
});
