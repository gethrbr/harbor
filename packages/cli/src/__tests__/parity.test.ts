// Guards for the logic that exists in more than one language.
//
// The hook scripts may import nothing outside Node's built-ins, so anything
// they need is written again in `.mjs`. Drift is not a compile error: it is a
// repo that stops matching its own binding, or a pause the hook does not
// honour. These tests keep the CLI's copy and the hook's copy in step.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point of the test is to exercise the FILE the agent actually executes.
import { normalizeOriginUrl as hookNormalize, repoArms as hookArms, tryLock as hookTryLock, lockPathFor as hookLockPathFor, OUTSIDE_REPOS_ORIGIN as HOOK_OUTSIDE, sessionOrigin as hookSessionOrigin, isHomeFolder as hookIsHomeFolder, localRepoKey as hookLocalRepoKey, LOCAL_REPO_HOST as HOOK_LOCAL_HOST } from '../../hooks/_shared.mjs';
import { LOCAL_REPO_HOST, OUTSIDE_REPOS_ORIGIN, effectiveOrigin, isHomeFolder, localRepoKey, normalizeOriginUrl } from '../origin.js';
import { resolveArms, type PauseMode, type PauseState } from '../state.js';

/** Every remote form a real `git remote get-url origin` produces. */
const ORIGIN_CASES: readonly string[] = [
  'https://github.com/acme/repo',
  'https://github.com/acme/repo.git',
  'https://github.com/Acme/Repo.git',
  'https://www.github.com/acme/repo',
  'git@github.com:acme/repo.git',
  'git@gitlab.example.com:group/sub/repo.git',
  'ssh://git@github.com/acme/repo.git',
  'ssh://git@github.com:22/acme/repo.git',
  'acme/repo',
  'https://user:token@github.com/acme/repo.git',
  'https://github.com/acme/repo/',
  'HTTPS://GitHub.com/ACME/Repo',
  '',
  '   ',
  'not a url at all',
  'http://[::1]:8080/acme/repo',
  'ssh://git@gitlab.acme.dev:2222/group/app.git',
  'https://github.com/acme/repo.git/',
];

describe('normalizeOriginUrl: CLI ⇄ hook', () => {
  it.each(ORIGIN_CASES)('agrees on %j', (raw) => {
    expect(normalizeOriginUrl(raw)).toBe(hookNormalize(raw));
  });

  it('collapses the forms that must resolve to one binding key', () => {
    const canonical = 'https://github.com/acme/repo';
    for (const form of [
      'git@github.com:acme/repo.git',
      'ssh://git@github.com/acme/repo',
      'https://github.com/Acme/Repo.git',
      'https://www.github.com/acme/repo/',
      'https://user:token@github.com/acme/repo.git',
      // The SSH port and a `.git` followed by a slash are both stripped, or each
      // would be a second key for this repo that matches no binding. Self-hosted
      // GitLab and Gitea hand out the first form by default.
      'ssh://git@github.com:2222/acme/repo',
      'https://github.com/acme/repo.git/',
    ]) {
      expect(normalizeOriginUrl(form)).toBe(canonical);
    }
  });

  // A remote with no host, `acme/repo`, gets `https://` prepended, so `acme`
  // becomes the hostname and it matches no forge. `git remote get-url` never
  // prints this form, but both copies must keep doing the same thing, or an
  // allowlist entry would point somewhere else.
  it('treats a bare org/repo as a hostname, not a GitHub shorthand', () => {
    expect(normalizeOriginUrl('acme/repo')).toBe('https://acme/repo');
    expect(hookNormalize('acme/repo')).toBe('https://acme/repo');
  });
});

describe('resolveArms: CLI ⇄ hook', () => {
  const origin = 'https://github.com/acme/repo';
  const other = 'https://github.com/acme/other';
  const modes: readonly (PauseMode | null)[] = ['off', 'capture', 'on', null];

  it('agrees across every combination of global and per-repo mode', () => {
    for (const global of modes) {
      for (const repo of modes) {
        const pause: PauseState = {
          global,
          repos: repo === null ? {} : { [origin]: repo },
        };
        for (const target of [origin, other]) {
          expect(resolveArms(pause, target)).toEqual(
            hookArms({ pause }, target)
          );
        }
      }
    }
  });

  it('the hook survives a config with no pause block at all', () => {
    expect(hookArms({}, origin)).toEqual({ recall: true, capture: true });
    expect(hookArms(null, origin)).toEqual({ recall: true, capture: true });
    expect(hookArms({ pause: null }, origin)).toEqual({
      recall: true,
      capture: true,
    });
  });
});

/**
 * Work outside a repo: one reserved key, and one rule for when a folder uses it. The
 * hooks gate on it and `status` / `doctor` / `check` report on it, so a drift here is
 * a folder the report calls on and the hook leaves off.
 */
describe('work outside a repo, CLI ⇄ hook', () => {
  const ORIGIN = 'https://github.com/acme/repo';
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function folder(remote: string | null): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'harbor-outside-parity-'));
    dirs.push(dir);
    if (remote !== null) {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    }
    return dir;
  }

  it('agrees on the reserved key, and both normalisers leave it as it is', () => {
    expect(HOOK_OUTSIDE).toBe(OUTSIDE_REPOS_ORIGIN);
    expect(normalizeOriginUrl(OUTSIDE_REPOS_ORIGIN)).toBe(OUTSIDE_REPOS_ORIGIN);
    expect(hookNormalize(OUTSIDE_REPOS_ORIGIN)).toBe(OUTSIDE_REPOS_ORIGIN);
  });

  it('agrees on which origin a folder is keyed on', async () => {
    const plain = await folder(null);
    const unbound = await folder('https://github.com/someone/else');
    for (const allowlist of [[], [ORIGIN], [ORIGIN, OUTSIDE_REPOS_ORIGIN]]) {
      for (const dir of [plain, unbound]) {
        expect(effectiveOrigin(dir, allowlist)).toBe(hookSessionOrigin(dir, new Set(allowlist)));
      }
    }
    // The two rules the keying exists for: a folder with no remote uses the key only
    // when it is on, and a repo with a remote never falls back to it.
    expect(effectiveOrigin(plain, [OUTSIDE_REPOS_ORIGIN])).toBe(OUTSIDE_REPOS_ORIGIN);
    expect(effectiveOrigin(plain, [ORIGIN])).toBe('');
    expect(effectiveOrigin(unbound, [OUTSIDE_REPOS_ORIGIN])).toBe('https://github.com/someone/else');
  });

  it('agrees on a repo with no remote: keyed on its first commit once bound, outside a repo before', async () => {
    const local = await mkdtemp(join(tmpdir(), 'harbor-local-parity-'));
    dirs.push(local);
    execFileSync('git', ['init', '-q'], { cwd: local });
    await writeFile(join(local, 'a.txt'), 'a\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: local });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
        '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'a'],
      { cwd: local }
    );
    expect(hookLocalRepoKey(local)).toBe(localRepoKey(local));
    expect(HOOK_LOCAL_HOST).toBe(LOCAL_REPO_HOST);
    const key = localRepoKey(local);
    expect(key).toMatch(/^https:\/\/local-repo\.harbor\.invalid\/[0-9a-f]{40}$/);
    expect(normalizeOriginUrl(key)).toBe(key);
    for (const allowlist of [[], [key], [OUTSIDE_REPOS_ORIGIN], [key, OUTSIDE_REPOS_ORIGIN]]) {
      expect(effectiveOrigin(local, allowlist)).toBe(hookSessionOrigin(local, new Set(allowlist)));
    }
    expect(effectiveOrigin(local, [key])).toBe(key);
    expect(effectiveOrigin(local, [OUTSIDE_REPOS_ORIGIN])).toBe(OUTSIDE_REPOS_ORIGIN);
    expect(effectiveOrigin(local, [])).toBe('');
    // A plain folder and a repo with no commit have no key at all.
    expect(localRepoKey(await folder(null))).toBe('');
  });

  /**
   * The home folder itself stays off with the key on, and a dotfiles repo there is
   * keyed on its own origin. Both copies read `HOME` at call time, so stubbing it here
   * reaches the hook's copy too.
   */
  it('agrees that the home folder itself stays off, and a folder inside it does not', async () => {
    const home = await folder(null);
    const inside = join(home, 'experiments');
    await mkdir(inside);
    const dotfiles = await folder('https://github.com/dana/dotfiles');
    const on = [OUTSIDE_REPOS_ORIGIN];
    try {
      vi.stubEnv('HOME', home);
      for (const dir of [home, inside]) {
        expect(isHomeFolder(dir)).toBe(hookIsHomeFolder(dir));
        expect(effectiveOrigin(dir, on)).toBe(hookSessionOrigin(dir, new Set(on)));
      }
      expect(isHomeFolder(home)).toBe(true);
      expect(effectiveOrigin(home, on)).toBe('');
      expect(effectiveOrigin(inside, on)).toBe(OUTSIDE_REPOS_ORIGIN);

      vi.stubEnv('HOME', dotfiles);
      expect(effectiveOrigin(dotfiles, on)).toBe('https://github.com/dana/dotfiles');
      expect(hookSessionOrigin(dotfiles, new Set(on))).toBe('https://github.com/dana/dotfiles');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Codex config path, CLI and hook.
//
// Codex reads its config from `CODEX_HOME`, else `~/.codex`. A writer that
// ignores the variable puts the bearer in a file the hook never reads: `init`
// reports success and recall is silently dead. Both resolvers honour it, and
// this test keeps them agreeing.
describe('Codex config path: CLI ⇄ hook', () => {
  const load = async (): Promise<{ cli: string; hook: string }> => {
    vi.resetModules();
    const { resolveCodexPaths } = await import('../providers/codex.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_shared.mjs');
    return {
      cli: resolveCodexPaths('/home/u').configTomlPath,
      hook: shared.CODEX_CONFIG_PATH as string,
    };
  };

  afterEach(() => {
    delete process.env.CODEX_HOME;
    vi.unstubAllEnvs();
  });

  it('agrees when CODEX_HOME is set', async () => {
    vi.stubEnv('HOME', '/home/u');
    process.env.CODEX_HOME = '/somewhere/else';
    const { cli, hook } = await load();
    expect(cli).toBe('/somewhere/else/config.toml');
    expect(cli).toBe(hook);
  });

  it('agrees when CODEX_HOME is absent', async () => {
    vi.stubEnv('HOME', '/home/u');
    delete process.env.CODEX_HOME;
    const { cli, hook } = await load();
    expect(cli).toBe('/home/u/.codex/config.toml');
    expect(cli).toBe(hook);
  });

  // A blank value is not a relocation. Treating it as one writes to
  // `/config.toml`, an absolute path at the filesystem root.
  it('agrees that a blank CODEX_HOME means "not set"', async () => {
    vi.stubEnv('HOME', '/home/u');
    process.env.CODEX_HOME = '  ';
    const { cli, hook } = await load();
    expect(cli).toBe('/home/u/.codex/config.toml');
    expect(cli).toBe(hook);
  });
});

// Cursor config path, CLI and hook: the opposite of the Codex case. Cursor's
// config-dir variable (`CURSOR_CONFIG_DIR`, else `XDG_CONFIG_HOME/cursor`)
// covers `cli-config.json` only: `mcp.json` and `hooks.json` always live under
// `homedir()`. Honouring the variable here puts the bearer where Cursor never
// looks, with `init` reporting success.
describe('Cursor config path: CLI ⇄ hook', () => {
  const load = async (): Promise<{ cli: string; hook: string }> => {
    vi.resetModules();
    const { resolveCursorPaths } = await import('../providers/cursor.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_shared.mjs');
    return {
      cli: resolveCursorPaths('/home/u').mcpJsonPath,
      hook: shared.CURSOR_MCP_PATH as string,
    };
  };

  afterEach(() => {
    delete process.env.CURSOR_CONFIG_DIR;
    delete process.env.XDG_CONFIG_HOME;
    vi.unstubAllEnvs();
  });

  it('agrees on `~/.cursor/mcp.json`', async () => {
    vi.stubEnv('HOME', '/home/u');
    const { cli, hook } = await load();
    expect(cli).toBe('/home/u/.cursor/mcp.json');
    expect(cli).toBe(hook);
  });

  it('agrees that CURSOR_CONFIG_DIR does NOT move it', async () => {
    vi.stubEnv('HOME', '/home/u');
    process.env.CURSOR_CONFIG_DIR = '/somewhere/else';
    const { cli, hook } = await load();
    expect(cli).toBe('/home/u/.cursor/mcp.json');
    expect(cli).toBe(hook);
  });

  it('agrees that XDG_CONFIG_HOME does NOT move it', async () => {
    vi.stubEnv('HOME', '/home/u');
    process.env.XDG_CONFIG_HOME = '/xdg';
    const { cli, hook } = await load();
    expect(cli).toBe('/home/u/.cursor/mcp.json');
    expect(cli).toBe(hook);
  });
});

// JSONC, CLI and hook.
//
// Cursor parses both of its config files as JSONC, and the hook may import
// nothing outside Node's built-ins, so there are two parsers. The writer also
// reports whether a comment was present, because it refuses to round-trip a
// commented file. Only the stripped text is shared and compared.
describe('stripJsonComments: CLI ⇄ hook', () => {
  const CASES: readonly string[] = [
    '{}',
    '{"a":1}',
    '{\n  // note\n  "a": 1\n}',
    '{ /* block */ "a": 1 }',
    // Every remote MCP entry is a URL and every URL contains `//`. A strip that
    // gets this wrong truncates the user's server address.
    '{"url":"https://mcp.example.com/x"}',
    '{"a":"he said \\"hi\\"" // trailing\n}',
    '{"a":"/* not a comment */"}',
    '{"a":"// not a comment"}',
    // Unterminated, because a hand-edited file can be: both sides must agree
    // about the result rather than one of them throwing.
    '{"a": 1 /* never closed',
    '',
  ];

  it.each(CASES)('agrees on %j', async (raw) => {
    vi.resetModules();
    const { stripJsonComments } = await import('../providers/cursor.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_shared.mjs');
    expect(stripJsonComments(raw).text).toBe(shared.stripJsonComments(raw));
  });
});

// The lock's release, CLI and hook.
//
// The hook has its own `tryLock`. Release removes the lock only while this
// holder still owns it: a holder judged stale and replaced must not delete its
// successor's live lock, or two writers share one critical section. The e2e
// only runs a holder that keeps its lock, so the agreement is pinned here.
describe('tryLock: a dispossessed hook holder does not delete the successor’s lock', () => {
  it('releases only the lockfile this acquisition created', async () => {
    const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const home = mkdtempSync(join(tmpdir(), 'harbor-hooklock-'));
    process.env.HARBOR_HOME = home;
    try {
      const target = join(home, 'synced-origins.json');

      // A takes the lock.
      const releaseA = hookTryLock(target) as (() => void) | null;
      expect(releaseA).not.toBeNull();

      // A is dispossessed: its lockfile is broken and B takes its own.
      const lockPath = hookLockPathFor(target) as string;
      rmSync(lockPath, { force: true });
      const releaseB = hookTryLock(target) as (() => void) | null;
      expect(releaseB).not.toBeNull();

      // A now finishes and releases. B is still inside.
      releaseA!();

      // B's lock must survive A's release, or nothing excludes a third writer.
      expect(existsSync(lockPath)).toBe(true);
      expect(hookTryLock(target)).toBeNull();

      // And B's own release still works.
      releaseB!();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      delete process.env.HARBOR_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// `src/lock.ts`'s `renewMs`, in the hook's copy: a section that waits on the network
// (the fire drain posts batches under it) keeps its lock past the 10s staleness bound,
// and a dispossessed holder never extends its successor's lease.
describe('tryLock: a renewing holder stays fresh, and touches only its own lockfile', () => {
  it('keeps its lockfile young while held, and stops at release', async () => {
    const { mkdtempSync, existsSync, rmSync, statSync, utimesSync, writeFileSync } = await import('node:fs');
    const home = mkdtempSync(join(tmpdir(), 'harbor-hooklock-renew-'));
    process.env.HARBOR_HOME = home;
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    try {
      const target = join(home, 'guardrail-fires.sending.jsonl');
      const lockPath = hookLockPathFor(target) as string;
      const old = new Date(Date.now() - 60_000);

      const release = hookTryLock(target, { renewMs: 10 }) as (() => void) | null;
      expect(release).not.toBeNull();
      utimesSync(lockPath, old, old);
      await sleep(60);
      expect(Date.now() - statSync(lockPath).mtimeMs).toBeLessThan(10_000);

      // Dispossessed: a successor's lockfile, aged, must stay aged.
      rmSync(lockPath, { force: true });
      writeFileSync(lockPath, JSON.stringify({ pid: 1, at: old.toISOString(), token: 'successor' }));
      utimesSync(lockPath, old, old);
      await sleep(60);
      expect(Date.now() - statSync(lockPath).mtimeMs).toBeGreaterThan(50_000);

      release!();
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      delete process.env.HARBOR_HOME;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/**
 * The hook refuses the agent a person-only verb, so it has to find the verb the
 * CLI will run. Both skip a value flag's value, and a drift in that list is a verb
 * the hook misreads: `harbor --project check off` runs `off`.
 */
describe('a help request, CLI ⇄ hook', () => {
  // The hook lets a person-only verb through when it is only asking for help, so the
  // two must agree on what help is, or the CLI runs what the hook let pass.
  it.each([
    [['review', '--help']],
    [['review', '-h']],
    [['review', '--help=1']],
    [['review', '--help', '--help=1']],
    [['review', '--help=1', '--help']],
    [['rules', '-h', '--h=0']],
    [['off', '--help=']],
  ])('agrees on %j', async (argv) => {
    const { parseArgs } = await import('../index.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_allow-once.mjs');
    const hookSeesHelp = shared.cliCall(argv).flags.has('help') || shared.cliCall(argv).flags.has('h');
    expect(hookSeesHelp).toBe(parseArgs(argv).verb === 'help');
  });
});

describe('the CLI verb, CLI ⇄ hook', () => {
  it('skips the same value flags', async () => {
    const { VALUE_FLAGS } = await import('../index.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_allow-once.mjs');
    expect([...shared.CLI_VALUE_FLAGS].sort()).toEqual([...VALUE_FLAGS].sort());
  });

  // `harbor fix` runs `harbor needs`; a guard that does not know the alias let an
  // agent run a person-only command under the page's name.
  it('reads the same verb aliases', async () => {
    const { VERB_ALIASES } = await import('../index.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_allow-once.mjs');
    expect({ ...shared.CLI_VERB_ALIASES }).toEqual({ ...VERB_ALIASES });
  });

  it.each([
    [['off']],
    [['off', '--global']],
    [['--project', 'check', 'off']],
    [['--cwd', '/repo', 'allow-once', 'K7Q2XM']],
    [['--cwd=/repo', 'on']],
    [['--json', 'uninstall']],
    [['check', 'npm', 'uninstall', 'x']],
    [['check', '--', 'harbor', 'off']],
    [['--', 'uninstall']],
    [['--workspace', '-x', 'off']],
  ])('reads %j as the same verb', async (argv) => {
    const { parseArgs } = await import('../index.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_allow-once.mjs');
    expect(shared.cliCall(argv).verb).toBe(parseArgs(argv).verb);
  });
});

/** The hook's default server is the CLI's, in both editions. */
describe('the default server, CLI ⇄ hook', () => {
  it("the hook's production URLs are the CLI's", async () => {
    const { resolveEndpoints } = await import('../endpoints.js');
    // @ts-expect-error: a plain `.mjs` with no types, imported on purpose.
    const shared = await import('../../hooks/_shared.mjs');
    const prod = resolveEndpoints({});
    expect(shared.PROD_API_URL).toBe(prod.apiUrl);
    expect(shared.PROD_MCP_URL).toBe(prod.mcpUrl);
  });
});
