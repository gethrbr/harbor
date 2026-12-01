import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HookPaths } from '../providers/claude.js';
import {
  COPILOT_HOST_ENV,
  COPILOT_HOST_VALUE,
  MANAGED_HOOK_EVENTS,
  configFaults,
  hasHooks,
  hasMcpServer,
  hooksFileContent,
  installHooks,
  installMcpServer,
  isOurHookCommand,
  mergeMcpServer,
  readInstalledHooks,
  readInstalledMcpUrl,
  readInstalledToken,
  removeMcpServer,
  resolveCopilotPaths,
  uninstallHooks,
  uninstallMcpServer,
} from '../providers/copilot.js';
// @ts-expect-error a plain `.mjs` with no types, imported on purpose: the parity
// cases below read the FILE Copilot runs, as `heal-parity.test.ts` does.
import * as hooks from '../../hooks/_shared.mjs';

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
  readonly command: string;
  readonly powershell?: string;
  readonly env: Record<string, string>;
  readonly timeoutSec: number;
  readonly timeout: number;
  readonly matcher?: string;
}

interface HooksFile {
  readonly version: number;
  readonly hooks: Record<string, Entry[]>;
}

const parsed = (platform: NodeJS.Platform = 'darwin'): HooksFile =>
  JSON.parse(hooksFileContent(PATHS, platform)) as HooksFile;

/** Copilot compiles a matcher as `^(?:PATTERN)$` (hooks reference). */
const matches = (matcher: string, toolName: string): boolean =>
  new RegExp(`^(?:${matcher})$`).test(toolName);

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-copilot-'));
  vi.stubEnv('COPILOT_HOME', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('resolveCopilotPaths', () => {
  it('is `<home>/.copilot/{hooks/harbor.json,mcp-config.json}` by default', () => {
    expect(resolveCopilotPaths(home)).toEqual({
      copilotDir: join(home, '.copilot'),
      hooksDir: join(home, '.copilot', 'hooks'),
      hooksJsonPath: join(home, '.copilot', 'hooks', 'harbor.json'),
      mcpConfigPath: join(home, '.copilot', 'mcp-config.json'),
    });
  });

  it('honours COPILOT_HOME, because Copilot does, and ignores a blank one', () => {
    vi.stubEnv('COPILOT_HOME', '/elsewhere/copilot');
    expect(resolveCopilotPaths(home).mcpConfigPath).toBe('/elsewhere/copilot/mcp-config.json');
    vi.stubEnv('COPILOT_HOME', '   ');
    expect(resolveCopilotPaths(home).copilotDir).toBe(join(home, '.copilot'));
  });
});

describe('hooksFileContent: the file Copilot reads', () => {
  it('writes version 1 and exactly the managed events, in Claude spelling', () => {
    const file = parsed();
    expect(file.version).toBe(1);
    expect(Object.keys(file.hooks).sort()).toEqual([...MANAGED_HOOK_EVENTS].sort());
    for (const event of Object.keys(file.hooks)) expect(event).toMatch(/^[A-Z]/);
  });

  it('registers no SessionStart: recall rides UserPromptSubmit, the latch PreCompact', () => {
    const file = parsed();
    expect(file.hooks.SessionStart).toBeUndefined();
    expect(file.hooks.UserPromptSubmit![0]!.command).toBe(PATHS.contextHookPath);
    expect(file.hooks.SubagentStart![0]!.command).toBe(PATHS.contextHookPath);
    expect(file.hooks.PreCompact![0]!.command).toBe(PATHS.compactHookPath);
    expect(file.hooks.Stop![0]!.command).toBe(PATHS.captureHookPath);
    expect(file.hooks.SessionEnd![0]!.command).toBe(PATHS.reportHookPath);
  });

  it('marks every entry as Copilot, the one signal the payload does not carry', () => {
    for (const entries of Object.values(parsed().hooks)) {
      for (const entry of entries) {
        expect(entry.type).toBe('command');
        expect(entry.env).toEqual({ [COPILOT_HOST_ENV]: COPILOT_HOST_VALUE });
      }
    }
  });

  it('carries the timeout under both names, in seconds', () => {
    for (const entries of Object.values(parsed().hooks)) {
      for (const entry of entries) {
        expect(entry.timeoutSec).toBe(entry.timeout);
        expect(entry.timeoutSec).toBeGreaterThan(0);
        expect(entry.timeoutSec).toBeLessThanOrEqual(10);
      }
    }
  });

  it('puts matchers on the two tool events and nowhere else', () => {
    const file = parsed();
    for (const [event, entries] of Object.entries(file.hooks)) {
      const tool = event === 'PreToolUse' || event === 'PostToolUse';
      for (const entry of entries) expect(entry.matcher !== undefined).toBe(tool);
    }
  });

  it("matches Copilot's MCP spelling on PreToolUse, and not its own snake_case tools", () => {
    const pre = parsed().hooks.PreToolUse![0]!.matcher!;
    for (const tool of ['Bash', 'Write', 'Edit', 'harbor-harbor_record_learning', 'github-mcp-server-merge_pull_request']) {
      expect(matches(pre, tool)).toBe(true);
    }
    // Shell input into a running shell, which has no Claude name.
    for (const tool of ['write_bash', 'write_powershell']) expect(matches(pre, tool)).toBe(true);
    for (const tool of ['Read', 'Grep', 'report_intent', 'apply_patch', 'task_complete', 'read_bash']) {
      expect(matches(pre, tool)).toBe(false);
    }
  });

  it('brings file rules after an edit, a read, a search or a shell call', () => {
    const post = parsed().hooks.PostToolUse![0]!.matcher!;
    for (const tool of ['Write', 'Edit', 'Read', 'Bash', 'Grep']) expect(matches(post, tool)).toBe(true);
    expect(matches(post, 'harbor-harbor_get_knowledge')).toBe(false);
  });

  it('gives Windows the .exe twin through PowerShell, and nobody else a powershell key', () => {
    expect(parsed('darwin').hooks.Stop![0]!.powershell).toBeUndefined();
    expect(parsed('win32').hooks.Stop![0]!.powershell).toBe(`& '${BIN}/session-capture.exe'`);
  });

  it('quotes a path with a space, since Copilot runs it through a shell', () => {
    const spaced = { ...PATHS, captureHookPath: '/Users/a b/.harbor/bin/session-capture.mjs' };
    const file = JSON.parse(hooksFileContent(spaced, 'darwin')) as HooksFile;
    expect(file.hooks.Stop![0]!.command).toBe("'/Users/a b/.harbor/bin/session-capture.mjs'");
    expect(isOurHookCommand(file.hooks.Stop![0]!.command)).toBe(true);
  });

  it('exits 0 from PreToolUse whatever the script does, and only there', () => {
    expect(parsed().hooks.PreToolUse![0]!.command).toBe(`${PATHS.toolContextHookPath} || true`);
    expect(parsed().hooks.PostToolUse![0]!.command).toBe(PATHS.toolContextHookPath);
    expect(parsed('win32').hooks.PreToolUse![0]!.powershell).toBe(
      `& '${BIN}/session-toolcontext.exe'; exit 0`
    );
  });

  // Copilot copies `command` into `bash` (hooks reference), so this runs the entry
  // the way it will run: a script that answers and then dies still gets its answer
  // out, and the exit Copilot sees is 0.
  it('runs the guard as bash does: the answer gets out and a crash exits 0', async () => {
    const script = join(home, 'a b', 'session-toolcontext.mjs');
    await mkdir(join(home, 'a b'), { recursive: true });
    await writeFile(script, '#!/bin/sh\necho \'{"permissionDecision":"deny"}\'\nexit 1\n');
    await chmod(script, 0o755);
    const file = JSON.parse(
      hooksFileContent({ ...PATHS, toolContextHookPath: script }, 'darwin')
    ) as HooksFile;
    const run = spawnSync('bash', ['-c', file.hooks.PreToolUse![0]!.command], {
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('{"permissionDecision":"deny"}');
    // And the guard does not hide it from the identity test or from doctor.
    expect(isOurHookCommand(file.hooks.PreToolUse![0]!.command)).toBe(true);
    expect(readInstalledHooks(JSON.stringify(file)).commands).toContain(script);
  });

  it('reads back as a complete install', () => {
    const installed = readInstalledHooks(hooksFileContent(PATHS, 'darwin'));
    expect(installed.installed).toBe(true);
    expect([...installed.events].sort()).toEqual([...MANAGED_HOOK_EVENTS].sort());
    expect(installed.commands.every((c) => c.startsWith(BIN))).toBe(true);
  });
});

describe('installHooks / uninstallHooks: one file, ours', () => {
  it('writes harbor.json, and a re-install rewrites rather than appends', async () => {
    const path = await installHooks(PATHS, home, 'darwin');
    await installHooks(PATHS, home, 'darwin');
    expect(path).toBe(join(home, '.copilot', 'hooks', 'harbor.json'));
    const file = JSON.parse(await readFile(path, 'utf8')) as HooksFile;
    expect(file.hooks.Stop).toHaveLength(1);
  });

  it('never touches another hook file in the same directory', async () => {
    const theirs = join(home, '.copilot', 'hooks', 'mine.json');
    await mkdir(join(home, '.copilot', 'hooks'), { recursive: true });
    await writeFile(theirs, '{"version":1,"hooks":{}}\n');
    await installHooks(PATHS, home, 'darwin');
    await uninstallHooks(home);
    expect(await readFile(theirs, 'utf8')).toBe('{"version":1,"hooks":{}}\n');
  });

  it('deletes harbor.json on uninstall', async () => {
    const path = await installHooks(PATHS, home, 'darwin');
    await uninstallHooks(home);
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it("leaves a harbor.json with none of our commands in it: it is somebody else's", async () => {
    const path = join(home, '.copilot', 'hooks', 'harbor.json');
    await mkdir(join(home, '.copilot', 'hooks'), { recursive: true });
    const foreign = '{"version":1,"hooks":{"Stop":[{"type":"command","command":"/opt/x.sh"}]}}\n';
    await writeFile(path, foreign);
    expect(hasHooks(foreign)).toBe(false);
    await uninstallHooks(home);
    expect(await readFile(path, 'utf8')).toBe(foreign);
  });

  it('is a no-op when there is nothing to remove', async () => {
    await expect(uninstallHooks(home)).resolves.toBe(join(home, '.copilot', 'hooks', 'harbor.json'));
  });
});

describe('mcp-config.json', () => {
  it("writes the entry in the shape `copilot mcp add --transport http` writes", () => {
    const root = JSON.parse(mergeMcpServer('', MCP_URL, 'tok')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(root.mcpServers.harbor).toEqual({
      tools: ['*'],
      type: 'http',
      url: MCP_URL,
      headers: { Authorization: 'Bearer tok' },
    });
  });

  it('keeps every foreign server and replaces ours', () => {
    const existing = JSON.stringify({
      mcpServers: {
        github: { type: 'http', url: 'https://gh.example', tools: ['*'] },
        harbor: { type: 'http', url: 'https://old.example', headers: { Authorization: 'Bearer old' } },
      },
    });
    const once = mergeMcpServer(existing, MCP_URL, 'new');
    const twice = mergeMcpServer(once, MCP_URL, 'new');
    expect(twice).toBe(once);
    const root = JSON.parse(once) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(root.mcpServers).sort()).toEqual(['github', 'harbor']);
    expect(readInstalledToken(once)).toBe('new');
    expect(readInstalledMcpUrl(once)).toBe(MCP_URL);
  });

  it('removeMcpServer takes ours out and leaves theirs', () => {
    const merged = mergeMcpServer(
      JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://gh.example' } } }),
      MCP_URL,
      'tok'
    );
    const removed = removeMcpServer(merged);
    expect(hasMcpServer(removed)).toBe(false);
    expect(JSON.parse(removed)).toEqual({
      mcpServers: { github: { type: 'http', url: 'https://gh.example' } },
    });
  });

  it('refuses to rewrite a file it cannot parse, and the preflight says so first', async () => {
    expect(() => mergeMcpServer('{not json', MCP_URL, 'tok')).toThrow(/mcp-config\.json/);
    await mkdir(join(home, '.copilot'), { recursive: true });
    await writeFile(join(home, '.copilot', 'mcp-config.json'), '{not json');
    const faults = await configFaults(home);
    expect(faults).toHaveLength(1);
    expect(faults[0]!.path).toBe(join(home, '.copilot', 'mcp-config.json'));
  });

  it('installs and uninstalls through the file', async () => {
    const path = await installMcpServer({ mcpUrl: MCP_URL, token: 'tok', home });
    expect(readInstalledToken(await readFile(path, 'utf8'))).toBe('tok');
    await uninstallMcpServer(home);
    expect(hasMcpServer(await readFile(path, 'utf8'))).toBe(false);
  });
});

// The writer and the hooks are two languages that must agree on two things, and a
// drift in either looks like a working install: every entry would set a variable
// the hooks do not read, so every Copilot session is counted as Claude Code's, or
// the hooks would look for the bearer in a file `init` never wrote.
describe('what the writer sets is what the hooks read', () => {
  interface SharedHooks {
    readonly HOME: string;
    readonly COPILOT_HOST_ENV: string;
    hostIsCopilot(): boolean;
    copilotMcpConfigPath(): string;
  }
  const shared = hooks as SharedHooks;

  it('names the same host variable, and the value the hooks test for', () => {
    expect(shared.COPILOT_HOST_ENV).toBe(COPILOT_HOST_ENV);
    vi.stubEnv(COPILOT_HOST_ENV, COPILOT_HOST_VALUE);
    expect(shared.hostIsCopilot()).toBe(true);
    vi.stubEnv(COPILOT_HOST_ENV, '');
    expect(shared.hostIsCopilot()).toBe(false);
  });

  // The hooks fix their home at import (each run is its own process), so the default
  // case is compared under that same home. Paths only: nothing is read or written.
  it('finds the bearer file where init writes it, with and without COPILOT_HOME', () => {
    expect(shared.copilotMcpConfigPath()).toBe(resolveCopilotPaths(shared.HOME).mcpConfigPath);
    vi.stubEnv('COPILOT_HOME', join(home, 'elsewhere'));
    expect(shared.copilotMcpConfigPath()).toBe(resolveCopilotPaths(home).mcpConfigPath);
    expect(shared.copilotMcpConfigPath()).toBe(join(home, 'elsewhere', 'mcp-config.json'));
  });
});
