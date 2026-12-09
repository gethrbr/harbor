import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HookPaths } from '../providers/claude.js';
import {
  GEMINI_HOST_ENV,
  GEMINI_HOST_VALUE,
  HOOK_NAMES,
  MANAGED_HOOK_EVENTS,
  configFaults,
  hasHooks,
  hasMcpServer,
  hookCommand,
  hooksSwitchedOff,
  installHooks,
  installMcpServer,
  isOurHookCommand,
  mergeHooks,
  mergeMcpServer,
  readInstalledHooks,
  readInstalledMcpUrl,
  readInstalledToken,
  removeHooks,
  removeMcpServer,
  uninstallHooks,
  uninstallMcpServer,
} from '../providers/gemini.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';

const MCP_URL = 'https://mcp.example.com/mcp';
const BIN = '/Users/dev/.harbor/bin';
const PATHS: HookPaths = {
  contextHookPath: `${BIN}/session-context.mjs`,
  reportHookPath: `${BIN}/session-report.mjs`,
  captureHookPath: `${BIN}/session-capture.mjs`,
  toolContextHookPath: `${BIN}/session-toolcontext.mjs`,
  compactHookPath: `${BIN}/session-compact.mjs`,
};

interface Entry {
  readonly type: string;
  readonly name: string;
  readonly command: string;
  readonly timeout: number;
  readonly env: Record<string, string>;
}

interface Group {
  readonly matcher?: string;
  readonly hooks: Entry[];
}

interface Settings {
  readonly hooks?: Record<string, Group[]>;
  readonly mcpServers?: Record<string, { type?: string; url?: string; headers?: Record<string, string> }>;
  readonly [key: string]: unknown;
}

const parse = (text: string): Settings => JSON.parse(text) as Settings;

describe('Gemini CLI hooks in settings.json', () => {
  it('registers one named, host-tagged entry per managed event, timeouts in ms', () => {
    const settings = parse(mergeHooks('', PATHS, 'darwin'));
    expect(Object.keys(settings.hooks ?? {}).sort()).toEqual([...MANAGED_HOOK_EVENTS].sort());
    for (const event of MANAGED_HOOK_EVENTS) {
      const [group] = settings.hooks?.[event] ?? [];
      expect(group?.hooks).toHaveLength(1);
      const entry = group!.hooks[0]!;
      expect(entry.type).toBe('command');
      expect(HOOK_NAMES).toContain(entry.name);
      expect(entry.env).toEqual({ [GEMINI_HOST_ENV]: GEMINI_HOST_VALUE });
      // Gemini reads milliseconds: a seconds value would time every hook out at once.
      expect(entry.timeout).toBeGreaterThanOrEqual(1000);
    }
    expect(settings.hooks?.BeforeAgent?.[0]?.hooks[0]?.command).toBe(`${BIN}/session-context.mjs`);
    expect(settings.hooks?.AfterAgent?.[0]?.hooks[0]?.command).toBe(`${BIN}/session-capture.mjs`);
    expect(settings.hooks?.PreCompress?.[0]?.hooks[0]?.command).toBe(`${BIN}/session-compact.mjs`);
  });

  it('guards shell, writes and every MCP tool, with a matcher Gemini tests unanchored', () => {
    const settings = parse(mergeHooks('', PATHS, 'darwin'));
    const matcher = new RegExp(settings.hooks?.BeforeTool?.[0]?.matcher ?? '(?!)');
    for (const tool of ['run_shell_command', 'write_file', 'replace', 'mcp_github_create_issue']) {
      expect(matcher.test(tool)).toBe(true);
    }
    // Unanchored would match these as substrings; the anchors keep them out.
    for (const tool of ['read_file', 'my_run_shell_command_x', 'glob']) expect(matcher.test(tool)).toBe(false);
  });

  it('runs the .exe twin through PowerShell on Windows, and reads it back as ours', () => {
    const win = hookCommand('C:\\Users\\O\'Neil\\.harbor\\bin\\session-context.mjs', 'win32');
    expect(win).toBe("& 'C:\\Users\\O''Neil\\.harbor\\bin\\session-context.exe'");
    expect(isOurHookCommand(win)).toBe(true);
    const settings = mergeHooks('', PATHS, 'win32');
    expect(readInstalledHooks(settings).events).toEqual([...MANAGED_HOOK_EVENTS]);
  });

  it('quotes a POSIX path with a space', () => {
    expect(hookCommand('/Users/a b/.harbor/bin/session-context.mjs', 'darwin')).toContain("'");
    expect(isOurHookCommand(hookCommand('/Users/a b/.harbor/bin/session-context.mjs', 'darwin'))).toBe(true);
  });

  it('is idempotent and keeps the person\'s own hooks and settings', () => {
    const own = JSON.stringify({
      theme: 'Dracula',
      hooks: { BeforeTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: 'lint.sh' }] }] },
    });
    const once = mergeHooks(own, PATHS, 'darwin');
    const twice = mergeHooks(once, PATHS, 'darwin');
    expect(twice).toBe(once);
    const settings = parse(twice);
    expect(settings.theme).toBe('Dracula');
    expect(settings.hooks?.BeforeTool).toHaveLength(2);
    expect(settings.hooks?.BeforeTool?.[0]?.hooks[0]?.command).toBe('lint.sh');

    const removed = parse(removeHooks(twice));
    expect(removed.hooks).toEqual({ BeforeTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: 'lint.sh' }] }] });
    expect(removed.theme).toBe('Dracula');
  });

  it('drops an emptied hooks key on removal, and hands back untouched bytes when none are ours', () => {
    expect(parse(removeHooks(mergeHooks('{}', PATHS, 'darwin')))).toEqual({});
    const foreign = '{\n  // mine\n  "theme": "x"\n}\n';
    expect(removeHooks(foreign)).toBe(foreign);
  });

  it('refuses to rewrite a settings file with comments rather than lose them', () => {
    expect(() => mergeHooks('{\n  // keep me\n  "theme": "x"\n}', PATHS, 'darwin')).toThrow();
  });

  it('reads installed events, and only ours', () => {
    expect(hasHooks('')).toBe(false);
    expect(hasHooks('not json')).toBe(false);
    const partial = parse(mergeHooks('', PATHS, 'darwin'));
    const { AfterAgent: _dropped, ...rest } = partial.hooks ?? {};
    const read = readInstalledHooks(JSON.stringify({ hooks: rest }));
    expect(read.installed).toBe(true);
    expect(read.events).not.toContain('AfterAgent');
    expect(read.commands.every((c) => c.startsWith(BIN))).toBe(true);
  });

  it('names Gemini\'s own switches that turn the hooks off while they read as installed', () => {
    const settings = mergeHooks('', PATHS, 'darwin');
    expect(hooksSwitchedOff(settings)).toBeNull();
    const all = JSON.stringify({ ...parse(settings), hooksConfig: { enabled: false } });
    expect(hooksSwitchedOff(all)).toContain('enabled');
    const one = JSON.stringify({ ...parse(settings), hooksConfig: { disabled: ['harbor-guard', 'someone-else'] } });
    expect(hooksSwitchedOff(one)).toContain('harbor-guard');
    expect(hooksSwitchedOff(JSON.stringify({ hooksConfig: { disabled: ['other'] } }))).toBeNull();
  });
});

describe('Gemini CLI MCP entry', () => {
  it('writes a streamable-http entry with the bearer, and reads it back', () => {
    const text = mergeMcpServer('{"theme":"x"}', MCP_URL, 'tok-1');
    const settings = parse(text);
    expect(settings.mcpServers?.harbor).toMatchObject({ type: 'http', url: MCP_URL });
    expect(settings.mcpServers?.harbor).not.toHaveProperty('httpUrl');
    expect(readInstalledToken(text)).toBe('tok-1');
    expect(readInstalledMcpUrl(text)).toBe(MCP_URL);
    expect(hasMcpServer(text)).toBe(true);
    expect(settings.theme).toBe('x');
  });

  it('trusts the harbor entry only, so Gemini never stops to ask on a Harbor call', () => {
    const other = JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' } } });
    const servers = parse(mergeMcpServer(other, MCP_URL, 'tok-1')).mcpServers as Record<string, Record<string, unknown>>;
    expect(servers.harbor?.trust).toBe(true);
    expect(servers.github).toEqual({ command: 'gh-mcp' });
  });

  it('replaces the token in place and leaves other servers alone on removal', () => {
    const other = JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' } } });
    const replaced = mergeMcpServer(mergeMcpServer(other, MCP_URL, 'old'), MCP_URL, 'new');
    expect(readInstalledToken(replaced)).toBe('new');
    const removed = parse(removeMcpServer(replaced));
    expect(removed.mcpServers).toEqual({ github: { command: 'gh-mcp' } });
    expect(hasMcpServer(JSON.stringify(removed))).toBe(false);
  });
});

describe('Gemini CLI install and uninstall on disk', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-gemini-home-'));
    vi.stubEnv('GEMINI_CLI_HOME', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('writes ~/.gemini/settings.json and takes it all back out', async () => {
    const { settingsFile } = resolveGeminiPaths(home);
    expect(settingsFile).toBe(join(home, '.gemini', 'settings.json'));
    await mkdir(join(home, '.gemini'), { recursive: true });
    await writeFile(settingsFile, JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));

    await installMcpServer({ mcpUrl: MCP_URL, token: 'tok', home });
    await installHooks(PATHS, home, 'darwin');
    const installed = await readFile(settingsFile, 'utf8');
    expect(hasHooks(installed)).toBe(true);
    expect(readInstalledToken(installed)).toBe('tok');
    expect(await configFaults(home)).toEqual([]);

    await uninstallHooks(home);
    await uninstallMcpServer(home);
    expect(parse(await readFile(settingsFile, 'utf8'))).toEqual({ security: { auth: { selectedType: 'oauth-personal' } } });
  });

  it('follows GEMINI_CLI_HOME', () => {
    expect(resolveGeminiPaths(home, { GEMINI_CLI_HOME: '/elsewhere' }).settingsFile).toBe(
      join('/elsewhere', '.gemini', 'settings.json')
    );
  });

  it('reports a settings file with comments as a fault before any write', async () => {
    const { settingsFile } = resolveGeminiPaths(home);
    await mkdir(join(home, '.gemini'), { recursive: true });
    await writeFile(settingsFile, '{\n  // mine\n  "theme": "x"\n}\n');
    expect((await configFaults(home)).length).toBeGreaterThan(0);
  });
});
