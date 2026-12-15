import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ANTIGRAVITY_HOST_ENV,
  ANTIGRAVITY_HOST_VALUE,
  HOOKS_KEY,
  MANAGED_HOOK_EVENTS,
  buildMcpServerEntry,
  configFaults,
  hasHooks,
  hasMcpServer,
  hookCommand,
  hookScriptOf,
  installHooks,
  installMcpServer,
  mergeHooks,
  mergeMcpServer,
  readInstalledHooks,
  readInstalledMcpUrl,
  readInstalledToken,
  removeHooks,
  removeMcpServer,
  resolveAntigravityPaths,
  uninstallHooks,
  uninstallMcpServer,
} from '../providers/antigravity.js';
import type { HookPaths } from '../providers/claude.js';

const MCP_URL = 'http://localhost:4100/mcp';
const BIN = '/Users/dev/.harbor/bin';
const PATHS: HookPaths = {
  contextHookPath: `${BIN}/session-context.mjs`,
  reportHookPath: `${BIN}/session-report.mjs`,
  captureHookPath: `${BIN}/session-capture.mjs`,
  toolContextHookPath: `${BIN}/session-toolcontext.mjs`,
  compactHookPath: `${BIN}/session-compact.mjs`,
};

interface Handler {
  readonly type: string;
  readonly command: string;
  readonly timeout: number;
}

interface Group {
  readonly matcher: string;
  readonly hooks: Handler[];
}

type NamedHook = Record<string, unknown>;

const parse = (text: string): Record<string, NamedHook> => JSON.parse(text) as Record<string, NamedHook>;

/** A user's own named hook, shaped as agy's hooks reference shows one. */
const LINT_CHECKER = {
  PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './scripts/lint.sh', timeout: 10 }] }],
};

let home = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-agy-provider-'));
  // Scratch everything a provider could resolve a home from.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('GEMINI_CLI_HOME', '');
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("Antigravity's hooks.json", () => {
  it('writes one named hook, "harbor", with agy\'s structure per event and timeouts in seconds', () => {
    const root = parse(mergeHooks('', PATHS, 'darwin'));
    expect(Object.keys(root)).toEqual([HOOKS_KEY]);
    const hook = root[HOOKS_KEY]!;
    expect(Object.keys(hook).sort()).toEqual([...MANAGED_HOOK_EVENTS].sort());
    expect(MANAGED_HOOK_EVENTS).toEqual(expect.arrayContaining(['PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop']));
    // Flat events take handlers; tool events take a matcher group.
    const [recall] = hook.PreInvocation as Handler[];
    expect(recall).toEqual({ type: 'command', command: `${ANTIGRAVITY_HOST_ENV}=${ANTIGRAVITY_HOST_VALUE} ${BIN}/session-context.mjs`, timeout: 8 });
    const [capture] = hook.Stop as Handler[];
    expect(capture?.command).toContain('session-capture.mjs');
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const [group] = hook[event] as Group[];
      expect(group?.matcher).toBe('*');
      expect(group?.hooks).toEqual([
        { type: 'command', command: `${ANTIGRAVITY_HOST_ENV}=${ANTIGRAVITY_HOST_VALUE} ${BIN}/session-toolcontext.mjs`, timeout: 5 },
      ]);
    }
    // No session end in agy, and session-report.mjs does nothing at a Stop.
    expect(JSON.stringify(hook)).not.toContain('session-report');
  });

  it('keeps every other named hook as it was, and is idempotent', () => {
    const before = JSON.stringify({ 'lint-checker': LINT_CHECKER, 'safety-gate': { enabled: false, PreToolUse: [] } });
    const once = mergeHooks(before, PATHS, 'darwin');
    expect(mergeHooks(once, PATHS, 'darwin')).toBe(once);
    const root = parse(once);
    expect(root['lint-checker']).toEqual(LINT_CHECKER);
    expect(root['safety-gate']).toEqual({ enabled: false, PreToolUse: [] });
  });

  it('removes only Harbor\'s key, and leaves a file without one byte for byte', () => {
    const merged = mergeHooks(JSON.stringify({ 'lint-checker': LINT_CHECKER }), PATHS, 'darwin');
    expect(parse(removeHooks(merged))).toEqual({ 'lint-checker': LINT_CHECKER });
    const theirs = '{ "lint-checker": {} }';
    expect(removeHooks(theirs)).toBe(theirs);
  });

  it('reads what is installed, and an `enabled: false` on Harbor\'s key', () => {
    const merged = mergeHooks('', PATHS, 'darwin');
    const read = readInstalledHooks(merged);
    expect(read.installed).toBe(true);
    expect(read.disabled).toBe(false);
    expect([...read.events].sort()).toEqual([...MANAGED_HOOK_EVENTS].sort());
    expect(read.commands).toContain(`${BIN}/session-context.mjs`);
    const off = parse(merged);
    off[HOOKS_KEY] = { ...off[HOOKS_KEY], enabled: false };
    expect(readInstalledHooks(JSON.stringify(off)).disabled).toBe(true);
    expect(hasHooks(JSON.stringify({ 'lint-checker': LINT_CHECKER }))).toBe(false);
    expect(hasHooks('not json')).toBe(false);
  });

  it('quotes a path with a quote in it, and writes cmd\'s form on Windows', () => {
    expect(hookCommand("/Users/o'neil/.harbor/bin/session-context.mjs", 'darwin')).toBe(
      `${ANTIGRAVITY_HOST_ENV}=${ANTIGRAVITY_HOST_VALUE} '/Users/o'\\''neil/.harbor/bin/session-context.mjs'`
    );
    const win = hookCommand('C:\\Users\\dev\\.harbor\\bin\\session-context.mjs', 'win32');
    expect(win).toMatch(/^set "HARBOR_HOST_AGENT=antigravity" && "C:\\Users\\dev\\.harbor\\bin\\session-context\.exe"$/);
    expect(hookScriptOf(win)).toBe('C:\\Users\\dev\\.harbor\\bin\\session-context.exe');
    expect(hookScriptOf('./scripts/lint.sh')).toBe('');
  });

  it('refuses to rewrite a file whose comments it would lose', () => {
    expect(() => mergeHooks('{ // mine\n "a": {} }', PATHS, 'darwin')).toThrow();
  });
});

describe("Antigravity's mcp_config.json", () => {
  it('writes the entry `agy mcp add --header "Authorization: Bearer ..." harbor <url>` writes', () => {
    // Read off agy 1.5.31 in a scratch HOME.
    expect(JSON.parse(mergeMcpServer('', MCP_URL, 'tok'))).toEqual({
      mcpServers: { harbor: { disabled: false, headers: { Authorization: 'Bearer tok' }, serverUrl: MCP_URL } },
    });
    expect(buildMcpServerEntry(MCP_URL, 'tok').serverUrl).toBe(MCP_URL);
  });

  it('keeps other servers, replaces its own, and removes only its own', () => {
    const theirs = JSON.stringify({ mcpServers: { github: { serverUrl: 'https://gh.example/mcp' } } });
    const merged = mergeMcpServer(mergeMcpServer(theirs, MCP_URL, 'old'), MCP_URL, 'new');
    expect(readInstalledToken(merged)).toBe('new');
    expect(readInstalledMcpUrl(merged)).toBe(MCP_URL);
    expect(hasMcpServer(merged)).toBe(true);
    expect(JSON.parse(removeMcpServer(merged))).toEqual(JSON.parse(theirs));
    expect(removeMcpServer(theirs)).toBe(theirs);
    // An entry written by hand with `url` still reads.
    expect(readInstalledMcpUrl(JSON.stringify({ mcpServers: { harbor: { url: MCP_URL } } }))).toBe(MCP_URL);
  });
});

describe('the files, under a scratch HOME', () => {
  it('writes ~/.gemini/config/{hooks,mcp_config}.json and nothing else of agy\'s', async () => {
    const agy = resolveAntigravityPaths(home);
    expect(agy.hooksFile).toBe(join(home, '.gemini', 'config', 'hooks.json'));
    expect(await installHooks(PATHS, home, 'darwin')).toBe(agy.hooksFile);
    expect(await installMcpServer({ mcpUrl: MCP_URL, token: 'tok', home })).toBe(agy.mcpFile);
    expect(hasHooks(await readFile(agy.hooksFile, 'utf8'))).toBe(true);
    expect(readInstalledToken(await readFile(agy.mcpFile, 'utf8'))).toBe('tok');

    await uninstallHooks(home);
    await uninstallMcpServer(home);
    expect(hasHooks(await readFile(agy.hooksFile, 'utf8'))).toBe(false);
    expect(hasMcpServer(await readFile(agy.mcpFile, 'utf8'))).toBe(false);
  });

  it('reports a hooks.json it cannot rewrite before init writes anything', async () => {
    const agy = resolveAntigravityPaths(home);
    await mkdir(agy.configDir, { recursive: true });
    await writeFile(agy.hooksFile, '{ "a": ');
    const faults = await configFaults(home);
    expect(faults.map((fault) => fault.path)).toEqual([agy.hooksFile]);
  });
});
