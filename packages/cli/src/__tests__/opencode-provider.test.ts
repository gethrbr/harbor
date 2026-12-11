// OpenCode's provider: the MCP entry spliced into a commented config, the plugin
// file written and removed, and the paths OpenCode itself reads. Every write goes
// to a scratch HOME.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { JsoncEditError, parseJsonc, removeMember, setMember } from '../providers/jsonc-edit.js';
import {
  configFaults,
  hasMcpServer,
  installMcpServer,
  installPlugin,
  mcpServerDisabled,
  mergeMcpServer,
  parseOpenCodeMajor,
  pluginInstalled,
  readInstalledMcpUrl,
  readInstalledPlugin,
  readInstalledToken,
  readOpenCodeConfig,
  readOpenCodePlugin,
  removeMcpServer,
  uninstallMcpServer,
  uninstallPlugin,
} from '../providers/opencode.js';
import { resolveOpenCodePaths } from '../providers/opencode-paths.js';

const HOOKS = {
  contextHookPath: '/h/.harbor/bin/session-context.mjs',
  reportHookPath: '/h/.harbor/bin/session-report.mjs',
  captureHookPath: '/h/.harbor/bin/session-capture.mjs',
  toolContextHookPath: '/h/.harbor/bin/session-toolcontext.mjs',
  compactHookPath: '/h/.harbor/bin/session-compact.mjs',
};

const COMMENTED = `{
  // my models
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet", /* default */
  "mcp": {
    // the team's database
    "db": { "type": "local", "command": ["db-mcp"] },
  },
}
`;

describe('jsonc-edit', () => {
  it('adds a member and keeps every comment and the trailing commas', () => {
    const out = setMember(COMMENTED, ['mcp'], 'harbor', { type: 'remote' });
    expect(out).toContain('// my models');
    expect(out).toContain('/* default */');
    expect(out).toContain('// the team\'s database');
    expect(parseJsonc(out)['mcp']).toEqual({ db: { type: 'local', command: ['db-mcp'] }, harbor: { type: 'remote' } });
  });

  it('replaces a member in place and removes it again, byte for byte', () => {
    const once = setMember(COMMENTED, ['mcp'], 'harbor', { url: 'a' });
    const twice = setMember(once, ['mcp'], 'harbor', { url: 'b' });
    expect(parseJsonc(twice)['mcp']).toMatchObject({ harbor: { url: 'b' } });
    expect(twice.match(/"harbor"/g)).toHaveLength(1);
    expect(removeMember(twice, ['mcp'], 'harbor')).toBe(COMMENTED);
  });

  it('creates the objects on the way, in an empty file or a file without them', () => {
    expect(parseJsonc(setMember('', ['mcp'], 'harbor', { a: 1 }))).toEqual({ mcp: { harbor: { a: 1 } } });
    expect(parseJsonc(setMember('{}', ['mcp'], 'harbor', { a: 1 }))).toEqual({ mcp: { harbor: { a: 1 } } });
    const plain = '{\n    "theme": "dark"\n}\n';
    const out = setMember(plain, ['mcp'], 'harbor', { a: 1 });
    // The file's own four-space indent is kept.
    expect(out).toContain('\n    "mcp": {\n        "harbor"');
    expect(parseJsonc(out)).toEqual({ theme: 'dark', mcp: { harbor: { a: 1 } } });
  });

  it('keeps a comment that was alone in an empty object', () => {
    const out = setMember('{\n  "mcp": {\n    // none yet\n  }\n}\n', ['mcp'], 'harbor', { a: 1 });
    expect(out).toContain('// none yet');
    expect(parseJsonc(out)).toEqual({ mcp: { harbor: { a: 1 } } });
  });

  it('removes the last member with the comma before it, and the only one', () => {
    const two = '{ "mcp": { "a": 1, "harbor": 2 } }';
    expect(parseJsonc(removeMember(two, ['mcp'], 'harbor'))).toEqual({ mcp: { a: 1 } });
    const one = '{ "mcp": { "harbor": 2 } }';
    expect(parseJsonc(removeMember(one, ['mcp'], 'harbor'))).toEqual({ mcp: {} });
    expect(removeMember('{"x":1}', ['mcp'], 'harbor')).toBe('{"x":1}');
  });

  it('keeps strings that look like comments or trailing commas', () => {
    const text = '{ "url": "http://a//b", "s": "a,}", "mcp": {} }';
    const out = setMember(text, ['mcp'], 'harbor', { a: 1 });
    expect(parseJsonc(out)).toEqual({ url: 'http://a//b', s: 'a,}', mcp: { harbor: { a: 1 } } });
  });

  it('refuses a file it cannot follow, and an mcp that is not an object', () => {
    expect(() => setMember('{ "a": ', ['mcp'], 'harbor', 1)).toThrow(JsoncEditError);
    expect(() => setMember('[1]', ['mcp'], 'harbor', 1)).toThrow(JsoncEditError);
    expect(() => setMember('{ "mcp": [] }', ['mcp'], 'harbor', 1)).toThrow('"mcp" is not an object');
    expect(() => setMember('{ /* open', ['mcp'], 'harbor', 1)).toThrow(JsoncEditError);
  });
});

describe('the MCP entry', () => {
  it('is the remote shape both OpenCode lines read, with the bearer in the header', () => {
    const out = mergeMcpServer(COMMENTED, 'http://localhost:4100/mcp', 'tok');
    expect(parseJsonc(out)['mcp']).toMatchObject({
      harbor: {
        type: 'remote',
        url: 'http://localhost:4100/mcp',
        enabled: true,
        oauth: false,
        codemode: false,
        headers: { Authorization: 'Bearer tok' },
      },
    });
    expect(readInstalledToken(out)).toBe('tok');
    expect(readInstalledMcpUrl(out)).toBe('http://localhost:4100/mcp');
    expect(hasMcpServer(out)).toBe(true);
    expect(removeMcpServer(out)).toBe(COMMENTED);
  });

  it('reads and replaces a 2.x entry under mcp.servers, leaving one copy', () => {
    const v2 = '{ "mcp": { "servers": { "harbor": { "type": "remote", "url": "old", "headers": { "Authorization": "Bearer old" } }, "gh": {} } } }';
    expect(readInstalledToken(v2)).toBe('old');
    const out = mergeMcpServer(v2, 'new', 'tok');
    const mcp = parseJsonc(out)['mcp'] as Record<string, Record<string, unknown>>;
    expect(mcp['servers']).toEqual({ gh: {} });
    expect(readInstalledToken(out)).toBe('tok');
    expect(hasMcpServer(removeMcpServer(out))).toBe(false);
  });

  it('takes the mcp object it made away again, but keeps one with a note in it', () => {
    const plain = '{\n  "theme": "dark"\n}\n';
    expect(removeMcpServer(mergeMcpServer(plain, 'u', 't'))).toBe(plain);
    const noted = '{\n  "theme": "dark",\n  "mcp": {\n    // servers go here\n  }\n}\n';
    const back = removeMcpServer(mergeMcpServer(noted, 'u', 't'));
    expect(back).toContain('// servers go here');
    expect(parseJsonc(back)).toEqual({ theme: 'dark', mcp: {} });
  });

  it('notices an entry switched off', () => {
    const off = '{ "mcp": { "harbor": { "enabled": false, "headers": { "Authorization": "Bearer t" } } } }';
    expect(mcpServerDisabled(off)).toBe(true);
    expect(mcpServerDisabled(mergeMcpServer(off, 'u', 't'))).toBe(false);
  });
});

describe('on disk, in a scratch HOME', () => {
  let home: string;
  const env = { ...process.env };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-opencode-'));
    delete process.env['XDG_CONFIG_HOME'];
    delete process.env['XDG_DATA_HOME'];
    delete process.env['OPENCODE_CONFIG_DIR'];
    delete process.env['OPENCODE_DB'];
    process.env['HARBOR_HOME'] = join(home, '.harbor');
  });

  afterEach(async () => {
    process.env = { ...env };
    await rm(home, { recursive: true, force: true });
  });

  it('writes into the person\'s opencode.jsonc, comments kept, and takes it out again', async () => {
    const dir = join(home, '.config', 'opencode');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'opencode.jsonc'), COMMENTED);
    const file = await installMcpServer({ mcpUrl: 'http://localhost:4100/mcp', token: 't1', home });
    expect(file).toBe(join(dir, 'opencode.jsonc'));
    expect(await readFile(file, 'utf8')).toContain('// the team\'s database');
    expect(readInstalledToken(await readOpenCodeConfig(home))).toBe('t1');
    await uninstallMcpServer(home);
    expect(await readFile(file, 'utf8')).toBe(COMMENTED);
  });

  it('takes its entry out of a config that starts with a UTF-8 BOM, byte for byte', async () => {
    const dir = join(home, '.config', 'opencode');
    await mkdir(dir, { recursive: true });
    const withBom = `\uFEFF${COMMENTED}`;
    await writeFile(join(dir, 'opencode.jsonc'), withBom);
    const file = await installMcpServer({ mcpUrl: 'http://localhost:4100/mcp', token: 't1', home });
    expect(readInstalledToken(await readOpenCodeConfig(home))).toBe('t1');
    await uninstallMcpServer(home);
    expect(await readFile(file, 'utf8')).toBe(withBom);
  });

  it('changes nothing when run twice, and swaps only the bearer on a new token', async () => {
    const dir = join(home, '.config', 'opencode');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'opencode.jsonc'), COMMENTED);
    const file = await installMcpServer({ mcpUrl: 'http://localhost:4100/mcp', token: 't1', home });
    const once = await readFile(file, 'utf8');
    await installMcpServer({ mcpUrl: 'http://localhost:4100/mcp', token: 't1', home });
    expect(await readFile(file, 'utf8')).toBe(once);
    await installMcpServer({ mcpUrl: 'http://localhost:4100/mcp', token: 't2', home });
    expect(await readFile(file, 'utf8')).toBe(once.replace('Bearer t1', 'Bearer t2'));
    await uninstallMcpServer(home);
    await uninstallMcpServer(home);
    expect(await readFile(file, 'utf8')).toBe(COMMENTED);
  });

  it('creates opencode.json when there is no config, and moves an entry found in another file', async () => {
    const dir = join(home, '.config', 'opencode');
    expect(await installMcpServer({ mcpUrl: 'u', token: 't', home })).toBe(join(dir, 'opencode.json'));
    // An old copy in config.json (1.x's name) goes when the entry is written again.
    await writeFile(join(dir, 'config.json'), '{ "mcp": { "harbor": { "headers": { "Authorization": "Bearer stale" } } } }');
    await installMcpServer({ mcpUrl: 'u', token: 't2', home });
    expect(hasMcpServer(await readFile(join(dir, 'config.json'), 'utf8'))).toBe(false);
    expect(readInstalledToken(await readFile(join(dir, 'opencode.json'), 'utf8'))).toBe('t2');
  });

  it('follows XDG_CONFIG_HOME and OPENCODE_CONFIG_DIR as OpenCode does', async () => {
    process.env['XDG_CONFIG_HOME'] = join(home, 'xdg');
    expect(resolveOpenCodePaths(home).configDir).toBe(join(home, 'xdg', 'opencode'));
    process.env['OPENCODE_CONFIG_DIR'] = join(home, 'custom');
    expect(resolveOpenCodePaths(home).pluginsDir).toBe(join(home, 'custom', 'plugins'));
    await installPlugin(HOOKS, home, 'darwin');
    expect(pluginInstalled(await readFile(join(home, 'custom', 'plugins', 'harbor.js'), 'utf8'))).toBe(true);
    process.env['OPENCODE_DB'] = 'other.db';
    expect(resolveOpenCodePaths(home).dbFile).toBe(join(home, '.local', 'share', 'opencode', 'other.db'));
  });

  it('writes the plugin, refuses a stranger\'s file, and removes only its own', async () => {
    const path = await installPlugin(HOOKS, home, 'darwin');
    const state = readInstalledPlugin(await readOpenCodePlugin(home));
    expect(state).toMatchObject({ installed: true, foreign: false });
    expect(state.config?.hooks.captureHookPath).toBe(HOOKS.captureHookPath);
    expect(state.config?.transcriptDir).toBe(join(home, '.harbor', 'opencode', 'sessions'));
    await uninstallPlugin(home);
    expect(await readOpenCodePlugin(home)).toBe('');

    await writeFile(path, 'export default { id: "mine" }\n');
    await expect(installPlugin(HOOKS, home, 'darwin')).rejects.toThrow("is not Harbor's plugin");
    await uninstallPlugin(home);
    expect(await readFile(path, 'utf8')).toBe('export default { id: "mine" }\n');
    expect(readInstalledPlugin(await readOpenCodePlugin(home))).toMatchObject({ installed: false, foreign: true });
  });

  it('reports a config it cannot read, before writing', async () => {
    const dir = join(home, '.config', 'opencode');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'opencode.json'), '{ "mcp": ');
    const faults = await configFaults(home);
    expect(faults.map((fault) => fault.path)).toEqual([join(dir, 'opencode.json')]);
    await expect(installMcpServer({ mcpUrl: 'u', token: 't', home })).rejects.toThrow();
    expect(await readFile(join(dir, 'opencode.json'), 'utf8')).toBe('{ "mcp": ');
  });
});

describe('which OpenCode', () => {
  it('reads the major version from opencode --version', () => {
    expect(parseOpenCodeMajor('2.4.6\n')).toBe(2);
    expect(parseOpenCodeMajor('opencode 1.14.2')).toBe(1);
    expect(parseOpenCodeMajor('')).toBeNull();
  });
});
