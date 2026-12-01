import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Check, CheckState } from '../render.js';

type StatusModule = typeof import('../commands/status.js');

let home: string;
let repo: string;
let status: StatusModule;

const MCP_URL = 'http://127.0.0.1:59999/mcp';
const ORIGIN = 'https://github.com/acme/repo';

const GIT = ((): string => {
  try {
    return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  } catch {
    return '/usr/bin/git';
  }
})();

/** A JWT whose only job is to be well-formed and carry an `exp`. */
function fakeJwt(): string {
  const encode = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  const exp = Math.floor((Date.now() + 24 * 60 * 60 * 1000) / 1000);
  return `${encode({ alg: 'HS256' })}.${encode({ exp, workspaceId: 'ws_1' })}.sig`;
}

async function writeAuthFile(): Promise<void> {
  await writeFile(
    join(home, 'auth.json'),
    JSON.stringify({
      runnerToken: fakeJwt(),
      workspaceId: 'ws_1',
      workspaceName: 'harbor',
      apiUrl: 'http://127.0.0.1:59999/v1',
      signedInAt: new Date(0).toISOString(),
    })
  );
}

async function writeClaude(opts: { hooks?: boolean } = {}): Promise<void> {
  const claudeDir = join(home, '.claude');
  await mkdir(claudeDir, { recursive: true });
  const settings: Record<string, unknown> = {
    mcpServers: {
      harbor: {
        type: 'http',
        url: MCP_URL,
        headers: { Authorization: `Bearer ${fakeJwt()}` },
      },
    },
  };
  if (opts.hooks ?? true) {
    settings.hooks = {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: 'command',
              command: join(home, 'bin', 'session-context.mjs'),
              timeout: 8,
            },
          ],
        },
      ],
    };
  }
  await writeFile(join(claudeDir, 'settings.json'), JSON.stringify(settings));
}

async function writeCodex(
  opts: { mcp?: boolean; hooks?: boolean; trusted?: boolean } = {}
): Promise<void> {
  const { mergeHooks, mergeHookTrust, mergeMcpServer, ourCodexHooks, resolveCodexPaths } =
    await import('../providers/codex.js');
  const paths = resolveCodexPaths();
  await mkdir(paths.codexDir, { recursive: true });

  if (opts.hooks ?? true) {
    await writeFile(
      paths.hooksJsonPath,
      mergeHooks('', {
        contextHookPath: join(home, 'bin', 'session-context.mjs'),
        reportHookPath: join(home, 'bin', 'session-report.mjs'),
        captureHookPath: join(home, 'bin', 'session-capture.mjs'),
        toolContextHookPath: join(home, 'bin', 'session-toolcontext.mjs'),
        compactHookPath: join(home, 'bin', 'session-compact.mjs'),
      })
    );
  }

  let config = '';
  if (opts.mcp ?? true) config = mergeMcpServer(config, MCP_URL, fakeJwt());
  if (opts.trusted ?? true) {
    // Stamped the way `init` stamps them: each of our hooks at the key Codex lists it
    // under, with the hash Codex computes (pinned in `codex-trust-tally.test.ts`).
    const { readFile } = await import('node:fs/promises');
    const json = await readFile(paths.hooksJsonPath, 'utf8').catch(() => '');
    config = mergeHookTrust(
      config,
      paths.hooksJsonPath,
      ourCodexHooks(json, paths.hooksJsonPath)
    );
  }
  if (config !== '') await writeFile(paths.configTomlPath, config);
}

async function writeCursor(
  opts: { mcp?: boolean; hooks?: boolean } = {}
): Promise<void> {
  const { mergeHooks, mergeMcpServer, resolveCursorPaths } = await import(
    '../providers/cursor.js'
  );
  const paths = resolveCursorPaths();
  await mkdir(paths.cursorDir, { recursive: true });

  if (opts.hooks ?? true) {
    await writeFile(
      paths.hooksJsonPath,
      mergeHooks('', {
        contextHookPath: join(home, 'bin', 'session-context.mjs'),
        reportHookPath: join(home, 'bin', 'session-report.mjs'),
        captureHookPath: join(home, 'bin', 'session-capture.mjs'),
        toolContextHookPath: join(home, 'bin', 'session-toolcontext.mjs'),
        compactHookPath: join(home, 'bin', 'session-compact.mjs'),
      })
    );
  }
  if (opts.mcp ?? true) {
    await writeFile(paths.mcpJsonPath, mergeMcpServer('', MCP_URL, fakeJwt()));
  }
}

async function writeSynced(
  origins: string[],
  pause?: Record<string, unknown>
): Promise<void> {
  await writeFile(
    join(home, 'synced-origins.json'),
    JSON.stringify({
      apiBase: 'http://127.0.0.1:59999/v1',
      origins,
      ...(pause ? { pause } : {}),
    })
  );
}

function find(checks: readonly Check[], label: string): Check | undefined {
  return checks.find((c) => c.label === label);
}

function stateOf(checks: readonly Check[], label: string): CheckState {
  const check = find(checks, label);
  if (!check) throw new Error(`No check labelled "${label}"`);
  return check.state;
}

function detailOf(checks: readonly Check[], label: string): string {
  return find(checks, label)?.detail ?? '';
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-status-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-status-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  const bin = join(home, 'path');
  await mkdir(bin, { recursive: true });
  await symlink(GIT, join(bin, 'git'));

  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', bin);
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  vi.resetModules();
  status = await import('../commands/status.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('status reports this repo from local files', () => {
  it('a clean machine fails on workspace and repo, and names the fix', async () => {
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Workspace')).toBe('fail');
    expect(stateOf(checks, 'Repo')).toBe('fail');
    expect(find(checks, 'Workspace')?.fix).toBeTruthy();
    // A machine that never ran `init` says "not bound", which is true of it.
    expect(detailOf(checks, 'Repo')).toContain('not bound');
  });

  /**
   * A cut-off `synced-origins.json` stops recall in every repo, and the Repo
   * line must not blame the binding for it. The fix is the same command either
   * way, which is why the two have to be told apart: `harbor bind` looks like a
   * no-op to somebody who knows the repo is bound.
   */
  it('names a damaged allowlist rather than blaming the binding', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeFile(
      join(home, 'synced-origins.json'),
      '{"apiBase":"http://127.0.0.1:59999/v1","origins":["https://github.com/ac'
    );
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Repo')).toBe('fail');
    expect(detailOf(checks, 'Repo')).toContain('is damaged');
    expect(detailOf(checks, 'Repo')).not.toContain('not bound');
    expect(find(checks, 'Repo')?.fix).toBe('harbor bind');
  });

  it('a wired Claude machine is green, and says nothing about Codex', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Workspace')).toBe('ok');
    expect(stateOf(checks, 'Repo')).toBe('ok');
    expect(stateOf(checks, 'Hooks')).toBe('ok');
    expect(stateOf(checks, 'Recording')).toBe('ok');
    // Most users run one agent. A line about an agent they do not have is noise,
    // and noise is what teaches people to stop reading the output.
    expect(find(checks, 'Codex')).toBeUndefined();
  });

  it('a PAUSED repo renders as paused, not as a fault', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeSynced([ORIGIN], { global: null, repos: { [ORIGIN]: 'off' } });
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Recording')).toBe('paused');
    expect(detailOf(checks, 'Recording')).toContain('on purpose');
    expect(checks.some((c) => c.state === 'fail')).toBe(false);
  });
});

/**
 * A folder with no git remote is work outside a repo: on when the workspace sends it to
 * a Space (the reserved key on the allowlist), paused when this machine ran `harbor off`
 * there, otherwise off, which is the person's to change and never a failure here.
 */
describe('status in a folder with no git remote', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';
  let plain: string;

  beforeEach(async () => {
    plain = await mkdtemp(join(tmpdir(), 'harbor-status-plain-'));
    await writeAuthFile();
    await writeClaude();
  });

  afterEach(async () => {
    await rm(plain, { recursive: true, force: true });
  });

  it('says where the work goes when the workspace sends it to a Space', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:59999/v1', origins: [ORIGIN, OUTSIDE], outsideReposSpace: 'Research' })
    );
    const checks = await status.runStatus({ cwd: plain });
    expect(find(checks, 'Repo')).toEqual({
      label: 'Repo',
      state: 'ok',
      detail: 'not a repo: work here goes to the "Research" Space',
    });
    expect(stateOf(checks, 'Recording')).toBe('ok');
  });

  it('warns, with the way to turn it on as the fix, when the workspace sends it nowhere', async () => {
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: plain });
    expect(find(checks, 'Repo')).toEqual({
      label: 'Repo',
      state: 'warn',
      detail: 'not a repo: Harbor is off here',
      fix: 'make it a git repo (git init, then a first commit), then harbor bind',
    });
    expect(checks.some((c) => c.state === 'fail')).toBe(false);
  });

  it('reads a pause on this machine as paused, with `harbor on` as the way back', async () => {
    await writeSynced([ORIGIN, OUTSIDE], { global: null, repos: { [OUTSIDE]: 'off' } });
    const checks = await status.runStatus({ cwd: plain });
    expect(find(checks, 'Repo')).toEqual({
      label: 'Repo',
      state: 'paused',
      detail: 'not a repo: paused on this machine',
      fix: 'harbor on',
    });
    expect(stateOf(checks, 'Recording')).toBe('paused');
  });
});

/**
 * The home folder itself stays off even when work outside a repo goes to a Space, and
 * `status` says so as the choice it is, never as "work here goes to". `HOME` is the
 * temp home here, so running in `home` is running in `~`.
 */
describe('status in the home folder itself', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';

  beforeEach(async () => {
    await writeAuthFile();
    await writeClaude();
  });

  it('names the folders inside it when the workspace sends work outside a repo to a Space', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:59999/v1', origins: [ORIGIN, OUTSIDE], outsideReposSpace: 'Research' })
    );
    const checks = await status.runStatus({ cwd: home });
    expect(find(checks, 'Repo')).toEqual({
      label: 'Repo',
      state: 'ok',
      detail: 'your home folder: Harbor stays off here; folders inside it go to the "Research" Space',
    });
    // No Recording line: it would read a switch that is not this folder's.
    expect(find(checks, 'Recording')).toBeUndefined();
  });

  it("gives today's off line when the workspace sends such work nowhere", async () => {
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: home });
    expect(find(checks, 'Repo')).toMatchObject({ state: 'warn', detail: 'not a repo: Harbor is off here' });
  });

  it('sends a pause to a folder inside it, since `harbor on` in the home folder does not lift it', async () => {
    await writeSynced([ORIGIN, OUTSIDE], { global: null, repos: { [OUTSIDE]: 'off' } });
    const checks = await status.runStatus({ cwd: home });
    expect(find(checks, 'Repo')).toEqual({
      label: 'Repo',
      state: 'paused',
      detail: 'not a repo: paused on this machine',
      fix: 'harbor on (in a folder inside your home folder)',
    });
  });
});

describe('status reports Codex', () => {
  it('registered but NOT trusted is a failure, and says which one', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeCodex({ trusted: false });
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: repo });
    // The sentence this line exists to be able to print. Codex lists these
    // hooks, reports them enabled, and never runs one.
    expect(stateOf(checks, 'Codex')).toBe('fail');
    expect(detailOf(checks, 'Codex')).toContain('trusted');
  });

  it('written and trusted is green, alongside Claude', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeCodex();
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Hooks')).toBe('ok');
    expect(stateOf(checks, 'Codex')).toBe('ok');
  });

  it('warns when one of our hooks was edited after Codex trusted it', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeCodex();
    await writeSynced([ORIGIN]);
    const { resolveCodexPaths } = await import('../providers/codex.js');
    const { readFile } = await import('node:fs/promises');
    const path = resolveCodexPaths().hooksJsonPath;
    const json = JSON.parse(await readFile(path, 'utf8')) as {
      hooks: Record<string, { hooks: { timeout: number }[] }[]>;
    };
    json.hooks.Stop![0]!.hooks[0]!.timeout = 30;
    await writeFile(path, JSON.stringify(json));
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Codex')).toBe('warn');
    expect(detailOf(checks, 'Codex')).toBe(
      '6 of 7 hooks trusted; Codex skips the rest (1 changed since it was trusted)'
    );
  });

  it('configured with no MCP bearer fails: the hooks have nothing to call with', async () => {
    await writeAuthFile();
    await writeClaude();
    await writeCodex({ mcp: false, trusted: false });
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Codex')).toBe('fail');
  });
});

describe('a Codex-ONLY machine is a correct install, not a broken one', () => {
  it('does not report Claude hooks as missing, and exits 0', async () => {
    await writeAuthFile();
    await writeCodex();
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: repo });

    expect(stateOf(checks, 'Codex')).toBe('ok');
    expect(find(checks, 'Hooks')).toBeUndefined();

    const { exitCodeFor } = await import('../render.js');
    expect(exitCodeFor(checks)).toBe(0);
  });

  it('still fails when NEITHER agent is wired: silence is not the fallback', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Hooks')).toBe('fail');
    expect(find(checks, 'Hooks')?.fix).toBe('harbor init');
  });
});

describe('status, on Cursor', () => {
  it('says nothing about Cursor on a machine that has neither', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeClaude();
    const checks = await status.runStatus({ cwd: repo });
    expect(find(checks, 'Cursor')).toBeUndefined();
  });

  it('WARNS when Cursor is here but never configured', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeClaude();
    await mkdir(join(home, '.cursor'), { recursive: true });
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Cursor')).toBe('warn');
    expect(detailOf(checks, 'Cursor')).toContain('not configured');
  });

  it('is green alongside Claude when both are wired', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeClaude();
    await writeCursor();
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Hooks')).toBe('ok');
    expect(stateOf(checks, 'Cursor')).toBe('ok');
    expect(detailOf(checks, 'Cursor')).toBe('15 installed');
  });

  it('FAILS when hooks are registered with no bearer for them', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeClaude();
    await writeCursor({ mcp: false });
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Cursor')).toBe('fail');
    expect(detailOf(checks, 'Cursor')).toContain('no MCP bearer');
  });

  it('a Cursor-ONLY machine reports no missing Claude hooks', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeCursor();
    const checks = await status.runStatus({ cwd: repo });
    expect(find(checks, 'Hooks')).toBeUndefined();
    expect(stateOf(checks, 'Cursor')).toBe('ok');
  });
});

describe('status, on Copilot', () => {
  async function writeCopilot(opts: { mcp?: boolean } = {}): Promise<void> {
    const copilot = await import('../providers/copilot.js');
    await copilot.installHooks({
      contextHookPath: join(home, 'bin', 'session-context.mjs'),
      reportHookPath: join(home, 'bin', 'session-report.mjs'),
      captureHookPath: join(home, 'bin', 'session-capture.mjs'),
      toolContextHookPath: join(home, 'bin', 'session-toolcontext.mjs'),
      compactHookPath: join(home, 'bin', 'session-compact.mjs'),
    });
    if (opts.mcp ?? true) await copilot.installMcpServer({ mcpUrl: MCP_URL, token: fakeJwt() });
  }

  it('a Copilot-ONLY machine reports no missing Claude hooks', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeCopilot();
    const checks = await status.runStatus({ cwd: repo });
    expect(find(checks, 'Hooks')).toBeUndefined();
    expect(stateOf(checks, 'Copilot')).toBe('ok');
    expect(detailOf(checks, 'Copilot')).toBe('7 installed');
  });

  it('FAILS when hooks are registered with no bearer for them', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeCopilot({ mcp: false });
    const checks = await status.runStatus({ cwd: repo });
    expect(stateOf(checks, 'Copilot')).toBe('fail');
    expect(detailOf(checks, 'Copilot')).toContain('no MCP bearer');
  });

  it('says nothing about Copilot on a machine that has none', async () => {
    await writeAuthFile();
    await writeSynced([ORIGIN]);
    await writeClaude();
    const checks = await status.runStatus({ cwd: repo });
    expect(find(checks, 'Copilot')).toBeUndefined();
  });
});

