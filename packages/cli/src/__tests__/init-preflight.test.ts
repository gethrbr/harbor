import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENDPOINTS = {
  apiUrl: 'http://localhost:8100/v1',
  mcpUrl: 'http://localhost:8101/mcp',
  webUrl: 'http://localhost:5174',
};

const seam = vi.hoisted(() => ({
  mintMcpToken: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return {
    ...actual,
    // `login` asks the server whether the stored token is still live before reusing it.
    listWorkspaces: vi.fn(async () => []),
    mintMcpToken: seam.mintMcpToken,
    listRepoBindings: vi.fn(async () => []),
    createRepoBinding: vi.fn(async () => {
      throw new Error('createRepoBinding must not be called: cwd is not a repo');
    }),
  };
});

let home: string;
let cwd: string;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-preflight-'));
  cwd = await mkdtemp(join(tmpdir(), 'harbor-preflight-cwd-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  vi.stubEnv('PATH', '');

  await mkdir(join(home, '.harbor'), { recursive: true });
  await writeFile(
    join(home, '.harbor', 'auth.json'),
    JSON.stringify({
      runnerToken: 'runner-jwt',
      workspaceId: 'ws_acme',
      workspaceName: 'Acme',
      apiUrl: ENDPOINTS.apiUrl,
      signedInAt: '2026-08-20T10:42:01.727Z',
    }),
    { mode: 0o600 }
  );

  seam.mintMcpToken.mockReset();
  seam.mintMcpToken.mockImplementation(
    async (_a: string, _b: string, _c: string, provider: string) => ({
      token: `mcp-${provider}`,
      expiresIn: '90d',
      connectionId: `conn_${provider}`,
    })
  );
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

describe('an unreadable agent config stops init before it writes', () => {
  it('refuses a truncated settings.json, having changed nothing', async () => {
    // What a crash mid-write leaves: valid JSON up to the cut.
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(
      join(home, '.claude', 'settings.json'),
      '{\n  "hooks": {\n    "UserPromptSubmit": [\n'
    );

    const { runInit } = await import('../commands/init.js');
    await expect(runInit({ cwd, endpoints: ENDPOINTS })).rejects.toThrow(
      /stopped before changing anything/
    );

    expect(seam.mintMcpToken).not.toHaveBeenCalled();
    expect(await exists(join(home, '.claude.json'))).toBe(false);
    expect(await exists(join(home, '.harbor', 'bin'))).toBe(false);
    expect(await exists(join(home, '.harbor', 'synced-origins.json'))).toBe(false);
  });

  it('names the full path and what to do about it', async () => {
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', 'settings.json'), '{ "hooks": ');

    const { runInit } = await import('../commands/init.js');
    const error = await runInit({ cwd, endpoints: ENDPOINTS }).catch((e: unknown) => e);
    const message = (error as Error).message;

    expect(message).toContain('~/.claude/settings.json');
    expect(message).toContain('will not rewrite a file it');
    expect(message).toContain('no credential was created');
  });

  it('refuses a Cursor config its own writer would refuse', async () => {
    // Not a JSON fault: `mcp.json` parses fine and the writer still declines,
    // because reserialising would delete the comment. A preflight that only
    // tested JSON validity would wave this machine through.
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(
      join(home, '.cursor', 'mcp.json'),
      '{\n  // from my dotfiles\n  "mcpServers": {}\n}\n'
    );

    const { runInit } = await import('../commands/init.js');
    const error = await runInit({ cwd, endpoints: ENDPOINTS, cursor: true }).catch(
      (e: unknown) => e
    );
    expect((error as Error).message).toMatch(/comments/i);
    expect(seam.mintMcpToken).not.toHaveBeenCalled();
  });

  it('says nothing about an agent this init is not configuring', async () => {
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(join(home, '.cursor', 'hooks.json'), '{ broken');

    const { runInit } = await import('../commands/init.js');
    const result = await runInit({ cwd, endpoints: ENDPOINTS, cursor: false });
    expect(result.installs.map((i) => i.agent)).toEqual(['claude']);
  });

  it('lets a healthy machine through', async () => {
    const { runInit } = await import('../commands/init.js');
    const result = await runInit({ cwd, endpoints: ENDPOINTS });
    expect(result.installs).toHaveLength(1);
    expect(await exists(join(home, '.claude', 'settings.json'))).toBe(true);
  });
});

describe("a config.toml Codex cannot parse stops init before it writes", () => {
  const BROKEN = '# mine\nmodel = "gpt-5\n\n[profiles.fast]\nmodel_reasoning_effort = "low"\n';

  /** A `codex` whose `features list` answers as 0.163.0 did; anything else fails. */
  async function fakeCodex(featuresList: { exit: number; stderr: string }): Promise<void> {
    const bin = join(home, 'fake-bin');
    await mkdir(bin, { recursive: true });
    const said = join(bin, 'features-list.err');
    await writeFile(said, `${featuresList.stderr.split('$CODEX_HOME').join(join(home, '.codex'))}\n`);
    const script = [
      '#!/bin/sh',
      'if [ "$1" = "features" ] && [ "$2" = "list" ]; then',
      `  /bin/cat '${said}' >&2`,
      `  exit ${featuresList.exit}`,
      'fi',
      'exit 1',
    ].join('\n');
    await writeFile(join(bin, 'codex'), `${script}\n`);
    await chmod(join(bin, 'codex'), 0o755);
    vi.stubEnv('PATH', bin);
  }

  const PARSE_ERROR = [
    'Error: failed to load bootstrap configuration',
    '',
    'Caused by:',
    '    0: $CODEX_HOME/config.toml:2:15: invalid basic string, expected `"`',
    '    1: TOML parse error at line 2, column 15',
  ].join('\n');

  it('refuses it, names where, and leaves the file as it was', async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), BROKEN);
    await fakeCodex({ exit: 1, stderr: PARSE_ERROR });

    const { runInit } = await import('../commands/init.js');
    const error = await runInit({ cwd, endpoints: ENDPOINTS, codex: true }).catch((e: unknown) => e);
    const message = (error as Error).message;
    expect(message).toMatch(/stopped before changing anything/);
    expect(message).toContain('~/.codex/config.toml: Codex cannot parse it (line 2, column 15:');
    expect(message).not.toContain('\u2014');
    expect(seam.mintMcpToken).not.toHaveBeenCalled();
    expect(await readFile(join(home, '.codex', 'config.toml'), 'utf8')).toBe(BROKEN);
    expect(await exists(join(home, '.codex', 'hooks.json'))).toBe(false);
  });

  it('lets through a file Codex reads, and a complaint that is not a parse error', async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), 'model = 5\n');
    await fakeCodex({
      exit: 1,
      stderr: 'Error: failed to load bootstrap configuration\n\nCaused by:\n    invalid type: integer `5`, expected a string\n    in `model`',
    });

    const { runInit } = await import('../commands/init.js');
    const result = await runInit({ cwd, endpoints: ENDPOINTS, codex: true });
    expect(result.installs.map((i) => i.agent)).toContain('codex');
    expect(await readFile(join(home, '.codex', 'config.toml'), 'utf8')).toContain('[mcp_servers.harbor]');
  });
});

/**
 * What the last `init` was told to leave alone,
 * so `harbor update` stops re-running `init` with no flags and wiring it back.
 */
describe('init records what it was told to skip', () => {
  it('writes the opt-outs it was given, and update replays them', async () => {
    const { runInit } = await import('../commands/init.js');
    await runInit({ cwd, endpoints: ENDPOINTS, codex: false, cursor: false, copilot: false });

    const { readInstallChoices, initArgv } = await import('../install-choices.js');
    const choices = await readInstallChoices();
    expect(choices).toEqual({
      codex: false,
      cursor: false,
      copilot: false,
      gemini: true,
      opencode: true,
      antigravity: true,
    });
    expect(initArgv(choices)).toEqual([
      'init',
      '--no-codex',
      '--no-cursor',
      '--no-copilot',
      '--no-import-rules',
    ]);
  });

  it('replays --no-import-rules whatever the last init did, so an update never sends rules', async () => {
    const { runInit } = await import('../commands/init.js');
    await runInit({ cwd, endpoints: ENDPOINTS, importRules: true });

    const { readInstallChoices, initArgv } = await import('../install-choices.js');
    expect(initArgv(await readInstallChoices())).toEqual(['init', '--no-import-rules']);
  });

  it('ignores the importRules and daemon keys an older init left behind', async () => {
    await writeFile(
      join(home, '.harbor', 'install.json'),
      JSON.stringify({ importRules: true, daemon: false })
    );

    const { readInstallChoices, initArgv } = await import('../install-choices.js');
    const choices = await readInstallChoices();
    // A record from before Copilot, Gemini CLI, OpenCode and Antigravity carries no key for
    // them, and opts out of nothing.
    expect(choices).toEqual({
      codex: true,
      cursor: true,
      copilot: true,
      gemini: true,
      opencode: true,
      antigravity: true,
    });
    expect(initArgv(choices)).toEqual(['init', '--no-import-rules']);

    const { parseArgs } = await import('../index.js');
    expect(parseArgs(['init', '--no-daemon', '--no-import-rules']).verb).toBe('init');
  });

  it('clears an old opt-out when init is re-run with no flags', async () => {
    const { runInit } = await import('../commands/init.js');
    await runInit({ cwd, endpoints: ENDPOINTS, cursor: false });
    await runInit({ cwd, endpoints: ENDPOINTS });

    const { readInstallChoices, initArgv } = await import('../install-choices.js');
    expect(initArgv(await readInstallChoices())).toEqual(['init', '--no-import-rules']);
  });

  it('opts out of nothing on a machine that has never run init', async () => {
    const { readInstallChoices, initArgv, NO_OPT_OUTS } = await import(
      '../install-choices.js'
    );
    expect(await readInstallChoices()).toEqual(NO_OPT_OUTS);
    expect(initArgv(NO_OPT_OUTS)).toEqual(['init', '--no-import-rules']);
  });
});
