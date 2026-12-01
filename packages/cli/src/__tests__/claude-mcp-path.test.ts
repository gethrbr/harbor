import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  installHooks,
  installMcpServer,
  readInstalledMcpUrl,
  readInstalledToken,
  resolveClaudePaths,
  uninstallMcpServer,
} from '../providers/claude.js';

let home = '';

const HOOKS = {
  contextHookPath: '/h/session-context.mjs',
  reportHookPath: '/h/session-report.mjs',
  captureHookPath: '/h/session-capture.mjs',
  toolContextHookPath: '/h/session-toolcontext.mjs',
  compactHookPath: '/h/session-compact.mjs',
};

const read = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-claude-path-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('installMcpServer', () => {
  it('writes the entry to ~/.claude.json, and never to ~/.claude/settings.json', async () => {
    const paths = resolveClaudePaths(home);
    expect(paths.mcpConfigPath).toBe(join(home, '.claude.json'));

    const written = await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'tok', home });
    expect(written).toBe(paths.mcpConfigPath);

    const config = await read(paths.mcpConfigPath);
    expect((config.mcpServers as Record<string, unknown>).harbor).toEqual({
      type: 'http',
      url: 'https://mcp.example/mcp',
      headers: { Authorization: 'Bearer tok' },
    });

    // The hooks file must not have grown an MCP entry as a side effect.
    if (existsSync(paths.settingsPath)) {
      expect((await read(paths.settingsPath)).mcpServers).toBeUndefined();
    }
  });

  it('preserves everything else in a ~/.claude.json that is already 115KB of somebody else’s state', async () => {
    const paths = resolveClaudePaths(home);
    await writeFile(
      paths.mcpConfigPath,
      JSON.stringify(
        {
          numStartups: 3635,
          mcpServers: { linear: { type: 'http', url: 'https://linear' } },
          projects: { '/repo': { history: ['one', 'two'] } },
        },
        null,
        2
      )
    );

    await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'tok', home });

    const config = await read(paths.mcpConfigPath);
    expect(config.numStartups).toBe(3635);
    expect(config.projects).toEqual({ '/repo': { history: ['one', 'two'] } });
    const servers = config.mcpServers as Record<string, unknown>;
    expect(servers.linear).toEqual({ type: 'http', url: 'https://linear' });
    expect(servers.harbor).toBeDefined();
  });

  it('migrates a pre-0.1.2 install: the stale settings.json entry goes, the hooks stay', async () => {
    const paths = resolveClaudePaths(home);
    await mkdir(paths.claudeDir, { recursive: true });
    // Exactly what 0.1.0 left behind, beside a user's own keys.
    await writeFile(
      paths.settingsPath,
      JSON.stringify({
        mcpServers: {
          harbor: { type: 'http', url: 'https://old', headers: { Authorization: 'Bearer stale' } },
          linear: { type: 'http', url: 'https://linear' },
        },
        permissions: { allow: ['Bash(ls)'] },
      })
    );

    await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'fresh', home });

    const settings = await read(paths.settingsPath);
    const stale = settings.mcpServers as Record<string, unknown>;
    expect(stale.harbor).toBeUndefined();
    // Theirs is not.
    expect(stale.linear).toEqual({ type: 'http', url: 'https://linear' });
    expect(settings.permissions).toEqual({ allow: ['Bash(ls)'] });

    expect(readInstalledToken(await readFile(paths.mcpConfigPath, 'utf8'))).toBe('fresh');
  });

  it('does not create a settings.json on a machine that never had one', async () => {
    const paths = resolveClaudePaths(home);
    await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'tok', home });
    // `ensureClaudeDir` makes the directory; the file is only written when there
    // is something of ours in it to remove.
    expect(existsSync(paths.settingsPath)).toBe(false);
  });
});

describe('the two files stay in their lanes', () => {
  it('installHooks writes settings.json and leaves ~/.claude.json alone', async () => {
    const paths = resolveClaudePaths(home);
    await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'tok', home });
    const before = await readFile(paths.mcpConfigPath, 'utf8');

    const written = await installHooks(HOOKS, home);
    expect(written).toBe(paths.settingsPath);

    expect(await readFile(paths.mcpConfigPath, 'utf8')).toBe(before);
    const settings = await read(paths.settingsPath);
    expect(settings.hooks).toBeDefined();
    expect(settings.mcpServers).toBeUndefined();
  });

  it('readInstalledToken/Url answer from ~/.claude.json: the file Claude Code connects from', async () => {
    const paths = resolveClaudePaths(home);
    await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'tok', home });
    const settings = await readFile(paths.settingsPath, 'utf8').catch(() => '');
    const config = await readFile(paths.mcpConfigPath, 'utf8');

    expect(readInstalledMcpUrl(config)).toBe('https://mcp.example/mcp');
    expect(readInstalledToken(config)).toBe('tok');
    expect(readInstalledToken(settings)).toBeNull();
  });
});

describe('uninstallMcpServer', () => {
  it('clears both homes, so an update cannot strand a bearer', async () => {
    const paths = resolveClaudePaths(home);
    await mkdir(paths.claudeDir, { recursive: true });
    await writeFile(
      paths.settingsPath,
      JSON.stringify({
        mcpServers: { harbor: { type: 'http', url: 'https://old', headers: { Authorization: 'Bearer stale' } } },
      })
    );
    await installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'tok', home });
    // The install already migrated it; put it back to prove the uninstall does
    // not depend on that having happened.
    await writeFile(
      paths.settingsPath,
      JSON.stringify({
        mcpServers: { harbor: { type: 'http', url: 'https://old', headers: { Authorization: 'Bearer stale' } } },
      })
    );

    await uninstallMcpServer(home);

    expect((await read(paths.mcpConfigPath)).mcpServers).toEqual({});
    expect((await read(paths.settingsPath)).mcpServers).toEqual({});
  });
});
