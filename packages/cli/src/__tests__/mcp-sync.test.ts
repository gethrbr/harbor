import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addJsonServer,
  addMcpServer,
  appendCodexServer,
  McpSyncError,
  previewUndo,
  readMcpSync,
  undoLastMcpWrite,
  type McpServerRow,
  type McpSyncOptions,
} from '../mcp-sync.js';

// Every path below is under a temp dir. The agent dirs are passed in, and the variables that
// move them are blanked, so nothing here can reach the real ~/.claude.json, ~/.codex or ~/.cursor.

let root: string;
let home: string;
let options: McpSyncOptions;

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, 'utf8');
}

const claudeJson = (): string => join(home, '.claude.json');
const codexToml = (): string => join(home, '.codex', 'config.toml');
const cursorJson = (): string => join(home, '.cursor', 'mcp.json');
const copilotJson = (): string => join(home, '.copilot', 'mcp-config.json');

beforeEach(async () => {
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('COPILOT_HOME', '');
  vi.stubEnv('XDG_CONFIG_HOME', '');
  vi.stubEnv('APPDATA', '');
  // Real path: macOS's tmpdir is a symlink, and Harbor writes through links to the real file.
  root = await realpath(await mkdtemp(join(tmpdir(), 'harbor-mcp-sync-')));
  home = join(root, 'home');
  await mkdir(home, { recursive: true });
  expect(home).not.toBe(homedir());
  options = {
    home,
    stateDir: join(home, '.harbor'),
    codexDir: join(home, '.codex'),
    copilotDir: join(home, '.copilot'),
    vscodeUserDirs: [],
    now: () => new Date('2026-12-15T10:42:07.000Z'),
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function row(view: Awaited<ReturnType<typeof readMcpSync>>, key: string): McpServerRow {
  const found = view.servers.find((server) => server.key === key);
  if (!found) throw new Error(`no row for ${key}`);
  return found;
}

const CLAUDE_BASE = {
  numStartups: 41,
  projects: { '/work/app': { allowedTools: [], mcpServers: {} } },
  mcpServers: {
    playwright: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: {} },
  },
};

const CODEX_BASE = '# my codex\nmodel = "gpt-5"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n';

describe('readMcpSync', () => {
  it('lists each server, which agents have it, and the exact lines each missing agent gets', async () => {
    await put(claudeJson(), JSON.stringify(CLAUDE_BASE, null, 2));
    await put(codexToml(), CODEX_BASE);
    await mkdir(join(home, '.cursor'), { recursive: true });

    const view = await readMcpSync(options);

    expect(view.agents).toEqual(['claude', 'codex', 'cursor']);
    const playwright = row(view, 'playwright');
    expect(playwright.has).toEqual(['claude']);
    expect(playwright.blocked).toBeNull();
    expect(playwright.targets.map((target) => target.agent)).toEqual(['codex', 'cursor']);
    expect(playwright.targets[0]!.lines).toEqual([
      '[mcp_servers.playwright]',
      'command = "npx"',
      'args = ["-y", "@playwright/mcp@latest"]',
    ]);
    expect(playwright.targets[0]!.shownPath).toBe('~/.codex/config.toml');
    expect(playwright.targets[1]!.lines.join('\n')).toBe(
      '"playwright": {\n  "command": "npx",\n  "args": [\n    "-y",\n    "@playwright/mcp@latest"\n  ]\n}'
    );
    expect(view.lastWrite).toBeNull();
  });

  it('matches one server across agents by what it is, not by its name', async () => {
    await put(claudeJson(), JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } } }));
    await put(codexToml(), '[mcp_servers.linear-app]\nurl = "https://mcp.linear.app/mcp"\n');

    const view = await readMcpSync(options);

    expect(view.servers).toHaveLength(1);
    expect(view.servers[0]!.has).toEqual(['claude', 'codex']);
    expect(view.servers[0]!.targets).toEqual([]);
  });

  it('never offers to copy a server with a secret in its env, headers or arguments', async () => {
    await put(
      claudeJson(),
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'ghp_PLANTED' } },
          remote: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { 'X-Workspace': 'acme' } },
          db: { command: 'npx', args: ['-y', 'pg-mcp', '--api-key', 'PLANTED_KEY'] },
          logs: { command: 'npx', args: ['logs-mcp'], env: { LOG_LEVEL: 'debug' } },
          scoped: { command: 'node', args: ['server.js'], cwd: '/work/tool' },
        },
      })
    );
    await mkdir(join(home, '.cursor'), { recursive: true });

    const view = await readMcpSync(options);

    expect(row(view, 'github').blocked).toBe('Has a secret, add it by hand');
    expect(row(view, 'remote').blocked).toBe('Has a secret, add it by hand');
    expect(row(view, 'db').blocked).toBe('Has a secret, add it by hand');
    expect(row(view, 'logs').blocked).toBe('Has a setting Harbor does not copy (env), add it by hand');
    expect(row(view, 'scoped').blocked).toBe('Has a setting Harbor does not copy (cwd), add it by hand');
    for (const server of view.servers) expect(server.targets).toEqual([]);
    expect(JSON.stringify(view)).not.toContain('PLANTED');
    await expect(addMcpServer(options, row(view, 'github'))).rejects.toBeInstanceOf(McpSyncError);
    expect(await readdir(join(home, '.cursor'))).toEqual([]);
  });

  it('never copies a Codex server with a token, env values or other settings', async () => {
    await put(
      codexToml(),
      [
        '[mcp_servers.timed]',
        'command = "timed-mcp"',
        'startup_timeout_sec = 20',
        '[mcp_servers.logs]',
        'command = "logs-mcp"',
        '[mcp_servers.logs.env]',
        'LOG_LEVEL = "debug"',
        '[mcp_servers.api]',
        'url = "https://api.example.com/mcp"',
        'bearer_token_env_var = "API_TOKEN"',
        '',
      ].join('\n')
    );
    await put(claudeJson(), '{}');

    const view = await readMcpSync(options);

    expect(row(view, 'timed').blocked).toBe('Has a setting Harbor does not copy (startup_timeout_sec), add it by hand');
    expect(row(view, 'logs').blocked).toBe('Has a setting Harbor does not copy (env), add it by hand');
    expect(row(view, 'api').blocked).toBe('Has a secret, add it by hand');
  });

  it('refuses a Cursor file with comments, a name already taken, and SSE for Codex', async () => {
    await put(
      claudeJson(),
      JSON.stringify({
        mcpServers: {
          docs: { type: 'sse', url: 'https://docs.example.com/sse' },
          fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
        },
      })
    );
    await put(cursorJson(), '{\n  // mine\n  "mcpServers": {}\n}\n');
    await put(codexToml(), '[mcp_servers.fetch]\ncommand = "other-fetch"\n');

    const view = await readMcpSync(options);

    expect(row(view, 'docs').refused).toEqual([
      { agent: 'codex', why: 'Codex reaches remote servers over HTTP only, and this one uses SSE' },
      { agent: 'cursor', why: '~/.cursor/mcp.json has comments, which Harbor would lose, so add it by hand' },
    ]);
    expect(row(view, 'fetch').refused).toContainEqual({ agent: 'codex', why: 'Codex already has a different server named fetch' });
  });
});

describe('addMcpServer', () => {
  it('writes each missing agent in its own format, keeps everything else, and backs up first', async () => {
    const claudeText = JSON.stringify(
      { ...CLAUDE_BASE, mcpServers: {}, oauthAccount: { email: 'x' } },
      null,
      2
    );
    await put(claudeJson(), claudeText);
    await put(codexToml(), CODEX_BASE);
    await put(copilotJson(), '{"mcpServers":{"keep":{"type":"local","command":"keep","args":[],"tools":["*"]}}}');
    await put(cursorJson(), JSON.stringify({ mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } } }));

    const before = await readMcpSync(options);
    const written = await addMcpServer(options, row(before, 'context7'));

    expect(written.map((file) => file.agent)).toEqual(['claude', 'codex', 'copilot']);
    const codex = await readFile(codexToml(), 'utf8');
    expect(codex.startsWith(CODEX_BASE)).toBe(true);
    expect(codex.slice(CODEX_BASE.length)).toBe('\n[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n');

    const claude = JSON.parse(await readFile(claudeJson(), 'utf8')) as Record<string, unknown>;
    expect(claude.oauthAccount).toEqual({ email: 'x' });
    expect(claude.projects).toEqual(CLAUDE_BASE.projects);
    expect(claude.mcpServers).toEqual({ context7: { type: 'http', url: 'https://mcp.context7.com/mcp' } });

    const copilot = JSON.parse(await readFile(copilotJson(), 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(copilot.mcpServers)).toEqual(['keep', 'context7']);
    expect(copilot.mcpServers.context7).toEqual({ type: 'http', url: 'https://mcp.context7.com/mcp', tools: ['*'] });

    for (const file of written) {
      expect(file.backup).toBe(`${file.path}.harbor-backup-2026-12-15T10-42-07-000Z`);
    }
    expect(await readFile(written[0]!.backup!, 'utf8')).toBe(claudeText);
    expect(await readFile(written[1]!.backup!, 'utf8')).toBe(CODEX_BASE);
    expect((await lstat(written[0]!.backup!)).mode & 0o777).toBe(0o600);
    // No temp file is left behind.
    expect((await readdir(join(home, '.codex'))).filter((name) => name.includes('harbor-tmp'))).toEqual([]);

    const after = await readMcpSync(options);
    expect(row(after, 'context7').has).toEqual(['claude', 'codex', 'cursor', 'copilot']);
    expect(after.lastWrite).toEqual({ at: '2026-12-15T10:42:07.000Z', key: 'context7', agents: ['claude', 'codex', 'copilot'] });
  });

  it('copies a Codex server into a JSON agent, creating its file when there is none', async () => {
    await put(codexToml(), '[mcp_servers.fetch]\ncommand = "uvx"\nargs = ["mcp-server-fetch"]\n');
    await mkdir(join(home, '.cursor'), { recursive: true });

    const view = await readMcpSync(options);
    const [file] = await addMcpServer(options, row(view, 'fetch'));

    expect(file).toEqual({ agent: 'cursor', path: cursorJson(), backup: null });
    expect(await readFile(cursorJson(), 'utf8')).toBe(
      '{\n  "mcpServers": {\n    "fetch": {\n      "command": "uvx",\n      "args": [\n        "mcp-server-fetch"\n      ]\n    }\n  }\n}\n'
    );
  });

  it('writes through a symlinked ~/.claude.json, leaving the link in place', async () => {
    const real = join(root, 'dotfiles', 'claude.json');
    await put(real, '{}\n');
    await symlink(real, claudeJson());
    await put(cursorJson(), JSON.stringify({ mcpServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } } }));

    await addMcpServer(options, row(await readMcpSync(options), 'fetch'));

    expect((await lstat(claudeJson())).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(real, 'utf8'))).toEqual({
      mcpServers: { fetch: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], env: {} } },
    });
  });

  it('puts back the files already written when a later one fails', async () => {
    await put(claudeJson(), '{"mcpServers":{"fetch":{"command":"uvx","args":["mcp-server-fetch"]}}}');
    await put(codexToml(), CODEX_BASE);
    await put(cursorJson(), '{}');
    const view = await readMcpSync(options);
    // Cursor's file turns into something Harbor will not rewrite after the plan was made.
    await put(cursorJson(), '{ // now with a comment\n}');

    await expect(addMcpServer(options, row(view, 'fetch'))).rejects.toThrow(
      /~\/\.cursor\/mcp\.json is not plain JSON.*Harbor put back the files it had already changed/
    );
    expect(await readFile(codexToml(), 'utf8')).toBe(CODEX_BASE);
    expect((await readMcpSync(options)).lastWrite).toBeNull();
  });
});

describe('undoLastMcpWrite', () => {
  async function addFetch(): Promise<void> {
    await put(claudeJson(), JSON.stringify({ numStartups: 1, mcpServers: {} }, null, 2) + '\n');
    await put(codexToml(), '[mcp_servers.fetch]\ncommand = "uvx"\nargs = ["mcp-server-fetch"]\n');
    await mkdir(join(home, '.cursor'), { recursive: true });
    await addMcpServer(options, row(await readMcpSync(options), 'fetch'));
  }

  it('puts every file back as it was, and removes a file Harbor created', async () => {
    await addFetch();
    expect(await previewUndo(options)).toEqual({
      key: 'fetch',
      lines: ['Take fetch out of ~/.claude.json.', 'Take fetch out of ~/.cursor/mcp.json.'],
    });

    await undoLastMcpWrite(options);

    expect(await readFile(claudeJson(), 'utf8')).toBe(JSON.stringify({ numStartups: 1, mcpServers: {} }, null, 2) + '\n');
    await expect(lstat(cursorJson())).rejects.toThrow(/ENOENT/);
    expect(await previewUndo(options)).toBeNull();
    await expect(undoLastMcpWrite(options)).rejects.toThrow('There is nothing to undo');
  });

  it('keeps a change an agent made since, taking out only the added entry', async () => {
    await addFetch();
    const now = JSON.parse(await readFile(claudeJson(), 'utf8')) as Record<string, unknown>;
    await put(claudeJson(), JSON.stringify({ ...now, numStartups: 2 }, null, 2) + '\n');

    await undoLastMcpWrite(options);

    expect(JSON.parse(await readFile(claudeJson(), 'utf8'))).toEqual({ numStartups: 2, mcpServers: {} });
  });

  it('changes nothing when the added entry was edited since', async () => {
    await addFetch();
    const now = JSON.parse(await readFile(claudeJson(), 'utf8')) as { mcpServers: Record<string, unknown> };
    const edited = JSON.stringify({ ...now, mcpServers: { fetch: { command: 'uvx', args: ['other'] } } }, null, 2);
    await put(claudeJson(), edited);
    const cursorNow = await readFile(cursorJson(), 'utf8');

    await expect(undoLastMcpWrite(options)).rejects.toThrow(/~\/\.claude\.json changed since Harbor added fetch.*nothing was undone/);
    expect(await readFile(claudeJson(), 'utf8')).toBe(edited);
    expect(await readFile(cursorJson(), 'utf8')).toBe(cursorNow);
  });

  it('takes out only the appended Codex table when config.toml changed since', async () => {
    await put(claudeJson(), JSON.stringify({ mcpServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } } }));
    await put(codexToml(), CODEX_BASE);
    await addMcpServer(options, row(await readMcpSync(options), 'fetch'));
    const written = await readFile(codexToml(), 'utf8');
    await put(codexToml(), written.replace('model = "gpt-5"', 'model = "gpt-5.1"'));

    await undoLastMcpWrite(options);

    expect(await readFile(codexToml(), 'utf8')).toBe(CODEX_BASE.replace('model = "gpt-5"', 'model = "gpt-5.1"'));
  });
});

describe('the format helpers', () => {
  it('keeps a JSON file indent and refuses a name already there', () => {
    expect(addJsonServer('{\n    "a": 1\n}', 'x', { url: 'u' }, 'f')).toBe(
      '{\n    "a": 1,\n    "mcpServers": {\n        "x": {\n            "url": "u"\n        }\n    }\n}'
    );
    expect(() => addJsonServer('{"mcpServers":{"x":{}}}', 'x', {}, '~/f.json')).toThrow('~/f.json already has a server named x');
  });

  it('appends a Codex table after a file with no final newline', () => {
    expect(appendCodexServer('a = 1', ['[mcp_servers.x]', 'url = "u"'])).toEqual({
      text: 'a = 1\n\n[mcp_servers.x]\nurl = "u"\n',
      appended: '\n\n[mcp_servers.x]\nurl = "u"\n',
    });
  });
});
