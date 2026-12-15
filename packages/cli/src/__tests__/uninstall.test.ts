import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_PACKAGE } from '../cli-package.js';
import { UNREACHED_HEAD } from '../edition-words.js';

/** PATH before `beforeEach` empties it: the one test that runs `git` needs it back. */
const REAL_PATH = process.env.PATH ?? '';

let home: string;

const HOOK_NAMES = [
  'session-context.mjs',
  'session-report.mjs',
  'session-capture.mjs',
  'session-toolcontext.mjs',
  'session-compact.mjs',
];

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A machine `init` has finished on: three agents wired, state on disk. */
async function wireEverything(): Promise<void> {
  const claude = await import('../providers/claude.js');
  const codex = await import('../providers/codex.js');
  const cursor = await import('../providers/cursor.js');

  const bin = join(home, '.harbor', 'bin');
  await mkdir(bin, { recursive: true });
  for (const name of HOOK_NAMES) await writeFile(join(bin, name), '// hook\n');
  const paths = {
    contextHookPath: join(bin, 'session-context.mjs'),
    reportHookPath: join(bin, 'session-report.mjs'),
    captureHookPath: join(bin, 'session-capture.mjs'),
    toolContextHookPath: join(bin, 'session-toolcontext.mjs'),
    compactHookPath: join(bin, 'session-compact.mjs'),
  };
  await writeFile(
    join(home, '.harbor', 'auth.json'),
    JSON.stringify({
      runnerToken: 'runner-jwt',
      workspaceId: 'ws',
      workspaceName: 'Acme',
      apiUrl: 'https://api.example/v1',
      signedInAt: '2026-09-01T00:00:00.000Z',
    }),
    { mode: 0o600 }
  );
  await writeFile(
    join(home, '.harbor', 'repos.json'),
    JSON.stringify({
      repos: [
        {
          originUrl: 'https://github.com/acme/repo',
          path: '/Users/x/src/repo',
          addedAt: '2026-09-01T00:00:00.000Z',
        },
      ],
    })
  );

  await claude.installMcpServer({ mcpUrl: 'https://mcp/', token: 'claude-jwt' });
  await claude.installHooks(paths);
  await codex.installMcpServer({ mcpUrl: 'https://mcp/', token: 'codex-jwt' });
  await codex.installHooks(paths);
  await cursor.installMcpServer({ mcpUrl: 'https://mcp/', token: 'cursor-jwt' });
  await cursor.installHooks(paths);
}

interface ServerCall {
  readonly method: string;
  readonly url: string;
  readonly bearer: string | null;
  readonly authFileExisted: boolean;
}
let calls: ServerCall[];
let answer: (call: ServerCall) => Response | Promise<Response>;

const revokedAnswer = (call: ServerCall): Response =>
  call.method === 'DELETE'
    ? new Response(JSON.stringify({ success: true, data: { revoked: true } }), { status: 200 })
    : new Response(JSON.stringify({ revoked: true }), { status: 200 });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-uninstall-'));
  calls = [];
  answer = revokedAnswer;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const call: ServerCall = {
        method: init?.method ?? 'GET',
        url: String(url),
        bearer: headers.Authorization?.replace(/^Bearer /, '') ?? null,
        authFileExisted: existsSync(join(home, '.harbor', 'auth.json')),
      };
      calls.push(call);
      return answer(call);
    })
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  // OpenCode's folder follows these; pinned so a machine that sets them is never reached.
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('OPENCODE_CONFIG_DIR', '');
  vi.stubEnv('PATH', '');

  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe('harbor uninstall, OpenCode', () => {
  it("deletes Harbor's plugin and its MCP entry, and leaves the person's own config", async () => {
    const opencode = await import('../providers/opencode.js');
    const dir = join(home, '.config', 'opencode');
    await mkdir(dir, { recursive: true });
    const own = '{\n  // mine\n  "theme": "dark"\n}\n';
    await writeFile(join(dir, 'opencode.jsonc'), own);
    const bin = join(home, '.harbor', 'bin');
    const paths = {
      contextHookPath: join(bin, 'session-context.mjs'),
      reportHookPath: join(bin, 'session-report.mjs'),
      captureHookPath: join(bin, 'session-capture.mjs'),
      toolContextHookPath: join(bin, 'session-toolcontext.mjs'),
      compactHookPath: join(bin, 'session-compact.mjs'),
    };
    await opencode.installMcpServer({ mcpUrl: 'https://mcp/', token: 'oc-jwt' });
    await opencode.installPlugin(paths);
    await writeFile(join(dir, 'plugins', 'mine.js'), 'export default {};\n');

    const { runUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    const row = result.agents.find((agent) => agent.agent === 'opencode');
    expect(row).toMatchObject({ hooks: 'removed', mcp: 'removed', error: null });
    expect(await exists(join(dir, 'plugins', 'harbor.js'))).toBe(false);
    expect(await exists(join(dir, 'plugins', 'mine.js'))).toBe(true);
    expect(await readFile(join(dir, 'opencode.jsonc'), 'utf8')).toBe(own);
  });
});

describe('harbor uninstall, Antigravity CLI', () => {
  it("takes Harbor's named hook and MCP entry out, and leaves the person's own hooks and servers", async () => {
    const antigravity = await import('../providers/antigravity.js');
    const agy = antigravity.resolveAntigravityPaths(home);
    await mkdir(agy.configDir, { recursive: true });
    const lint = { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] };
    await writeFile(agy.hooksFile, JSON.stringify({ 'lint-checker': lint }));
    await writeFile(agy.mcpFile, JSON.stringify({ mcpServers: { github: { serverUrl: 'https://gh/mcp' } } }));
    const bin = join(home, '.harbor', 'bin');
    await antigravity.installHooks({
      contextHookPath: join(bin, 'session-context.mjs'),
      reportHookPath: join(bin, 'session-report.mjs'),
      captureHookPath: join(bin, 'session-capture.mjs'),
      toolContextHookPath: join(bin, 'session-toolcontext.mjs'),
      compactHookPath: join(bin, 'session-compact.mjs'),
    });
    await antigravity.installMcpServer({ mcpUrl: 'https://mcp/', token: 'agy-jwt' });

    const { runUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(result.agents.find((agent) => agent.agent === 'antigravity')).toMatchObject({ hooks: 'removed', mcp: 'removed', error: null });
    expect(JSON.parse(await readFile(agy.hooksFile, 'utf8'))).toEqual({ 'lint-checker': lint });
    expect(JSON.parse(await readFile(agy.mcpFile, 'utf8'))).toEqual({ mcpServers: { github: { serverUrl: 'https://gh/mcp' } } });
  });
});

describe('harbor uninstall', () => {
  it('takes every hook, every bearer and ~/.harbor off', async () => {
    await wireEverything();
    const { runUninstall, removedAnything } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    const claude = await import('../providers/claude.js');
    const codex = await import('../providers/codex.js');
    const cursor = await import('../providers/cursor.js');
    expect(
      claude.readInstalledHooks(await readFile(join(home, '.claude', 'settings.json'), 'utf8'))
        .installed
    ).toBe(false);
    expect(
      codex.hasHooks(await readFile(join(home, '.codex', 'hooks.json'), 'utf8'))
    ).toBe(false);
    expect(
      cursor.hasHooks(await readFile(join(home, '.cursor', 'hooks.json'), 'utf8'))
    ).toBe(false);

    // And the live workspace bearer in each agent's config.
    expect(
      claude.readInstalledToken(await readFile(join(home, '.claude.json'), 'utf8'))
    ).toBeNull();
    expect(
      codex.hasMcpServer(await readFile(join(home, '.codex', 'config.toml'), 'utf8'))
    ).toBe(false);
    expect(
      cursor.hasMcpServer(await readFile(join(home, '.cursor', 'mcp.json'), 'utf8'))
    ).toBe(false);

    expect(await exists(join(home, '.harbor'))).toBe(false);
    expect(removedAnything(result)).toBe(true);
  });

  it('takes the retired sync job and its memory files off, through the runner it is given', async () => {
    await wireEverything();
    // What a 0.5.x machine still has: the scheduled job, and the memories it wrote
    // beside Claude Code's own.
    const plist = join(home, 'Library', 'LaunchAgents', 'com.harbor.daemon.plist');
    const timer = join(home, '.config', 'systemd', 'user', 'harbor-daemon.timer');
    for (const unit of [plist, timer]) {
      await mkdir(dirname(unit), { recursive: true });
      await writeFile(unit, 'unit\n');
    }
    const memory = join(home, '.claude', 'projects', '-Users-x-src-repo', 'memory');
    await mkdir(memory, { recursive: true });
    await writeFile(join(memory, 'team--use-pnpm.md'), 'use pnpm\n');
    await writeFile(join(memory, 'MEMORY.md'), 'mine\n');

    const ran: string[][] = [];
    const { runUninstall, removedAnything, renderUninstall } = await import(
      '../commands/uninstall.js'
    );
    const result = await runUninstall({
      run: async (argv) => {
        ran.push([...argv]);
        return true;
      },
    });

    expect(result.retired.job).toBe('removed');
    expect(ran[0]?.[0]).toBe(process.platform === 'darwin' ? 'launchctl' : 'systemctl');
    expect(await exists(join(memory, 'team--use-pnpm.md'))).toBe(false);
    expect(await readFile(join(memory, 'MEMORY.md'), 'utf8')).toBe('mine\n');
    expect(removedAnything(result)).toBe(true);
    expect(renderUninstall(result)).toContain('old sync   its background job and');
  });

  it('names a synced file a person edited, and leaves it', async () => {
    await wireEverything();
    // A real checkout this time, registered the way `bind` registered it.
    const repo = join(home, 'src', 'repo');
    const docs = join(repo, '.claude', 'docs');
    await mkdir(docs, { recursive: true });
    const { hashDocument, renderManifest } = await import('../documents/manifest.js');
    await writeFile(
      join(docs, '.harbor-managed'),
      renderManifest([{ file: 'runbook.md', sha256: hashDocument('# Runbook\n') }])
    );
    await writeFile(join(docs, 'runbook.md'), '# Runbook\n\nMy own step.\n');
    await writeFile(
      join(home, '.harbor', 'repos.json'),
      JSON.stringify({
        repos: [
          { originUrl: 'https://github.com/acme/repo', path: repo, addedAt: '2026-09-01T00:00:00.000Z' },
        ],
      })
    );

    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(await readFile(join(docs, 'runbook.md'), 'utf8')).toBe('# Runbook\n\nMy own step.\n');
    expect(result.retired.kept).toEqual([{ path: join(docs, 'runbook.md'), why: 'edited' }]);
    const text = renderUninstall(result);
    expect(text).toContain('Left in place');
    expect(text).toContain('runbook.md, edited since Harbor wrote it, so it is yours now');
  });

  it('is safe to run twice, and says so rather than claiming a second teardown', async () => {
    await wireEverything();
    const { runUninstall, removedAnything, renderUninstall, uninstallExitCode } =
      await import('../commands/uninstall.js');
    await runUninstall();

    const second = await runUninstall();

    expect(removedAnything(second)).toBe(false);
    expect(uninstallExitCode(second)).toBe(0);
    expect(renderUninstall(second)).toContain('Nothing of Harbor');
    expect(await exists(join(home, '.harbor'))).toBe(false);
  });

  it('cleans the other agents when one config cannot be read, and says which', async () => {
    await wireEverything();
    await writeFile(join(home, '.cursor', 'hooks.json'), '{ "hooks": ');

    const { runUninstall, renderUninstall, uninstallExitCode } = await import(
      '../commands/uninstall.js'
    );
    const result = await runUninstall();

    const claude = await import('../providers/claude.js');
    expect(
      claude.readInstalledHooks(await readFile(join(home, '.claude', 'settings.json'), 'utf8'))
        .installed
    ).toBe(false);
    const cursorRow = result.agents.find((a) => a.agent === 'cursor');
    expect(cursorRow?.hooks).toBe('failed');
    expect(cursorRow?.error).toMatch(/hooks\.json/);
    expect(renderUninstall(result)).toContain('could not be cleaned');
    // A machine still carrying something of ours must not exit 0.
    expect(uninstallExitCode(result)).toBe(1);
  });

  it('leaves files it did not write', async () => {
    await wireEverything();
    await writeFile(join(home, '.claude', 'CLAUDE.md'), 'my own notes\n');
    // A setting of theirs in the same file as our hooks block.
    const settingsPath = join(home, '.claude', 'settings.json');
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    settings.model = 'opus';
    await writeFile(settingsPath, JSON.stringify(settings, null, 2));

    const { runUninstall } = await import('../commands/uninstall.js');
    await runUninstall();

    expect(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('my own notes\n');
    const after = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(after.model).toBe('opus');
    expect(after.hooks).toBeUndefined();
  });

  it("puts the user's files back as they were, beyond taking our entries out", async () => {
    // Their own, before Harbor arrived: a 0644 settings.json and hooks.json, and a
    // Codex Stop hook that must stay.
    const settingsPath = join(home, '.claude', 'settings.json');
    const hooksJsonPath = join(home, '.codex', 'hooks.json');
    await mkdir(dirname(settingsPath), { recursive: true });
    await mkdir(dirname(hooksJsonPath), { recursive: true });
    await writeFile(settingsPath, JSON.stringify({ model: 'opus' }), { mode: 0o644 });
    const userStop = { hooks: [{ type: 'command', command: '/usr/local/bin/notify-done' }] };
    await writeFile(hooksJsonPath, JSON.stringify({ hooks: { Stop: [userStop] } }), {
      mode: 0o644,
    });
    await wireEverything();
    const claude = await import('../providers/claude.js');
    await claude.installProjectOrigin({ repoPath: '/Users/x/src/never-opened', originUrl: 'https://github.com/acme/repo' });
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);

    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    await runUninstall();

    // 1. The modes init changed are the user's again.
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o644);
    expect((await stat(hooksJsonPath)).mode & 0o777).toBe(0o644);
    // 2. Our description goes even though their hook stays.
    const hooksJson = JSON.parse(await readFile(hooksJsonPath, 'utf8')) as Record<string, unknown>;
    expect(hooksJson).toEqual({ hooks: { Stop: [userStop] } });
    // 3. A project entry only our server made goes with it.
    const claudeJson = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')) as {
      projects?: Record<string, unknown>;
    };
    expect(claudeJson.projects?.['/Users/x/src/never-opened']).toBeUndefined();
    // 4. A second run has no entries "above" to point at.
    const second = renderUninstall(await runUninstall());
    expect(second).not.toContain('entries above');
    expect(second).toContain('your agent config files, untouched');
  });

  it("keeps a project entry Claude Code wrote, and the user's own hooks.json description", async () => {
    const hooksJsonPath = join(home, '.codex', 'hooks.json');
    await mkdir(dirname(hooksJsonPath), { recursive: true });
    await writeFile(hooksJsonPath, JSON.stringify({ description: 'my hooks', hooks: {} }));
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ projects: { '/Users/x/src/repo': { allowedTools: ['Bash(make:*)'] } } })
    );
    await wireEverything();
    const claude = await import('../providers/claude.js');
    await claude.installProjectOrigin({ repoPath: '/Users/x/src/repo', originUrl: 'https://github.com/acme/repo' });

    const { runUninstall } = await import('../commands/uninstall.js');
    await runUninstall();

    expect(JSON.parse(await readFile(hooksJsonPath, 'utf8'))).toMatchObject({
      description: 'my hooks',
    });
    const claudeJson = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')) as {
      projects: Record<string, Record<string, unknown>>;
    };
    expect(claudeJson.projects['/Users/x/src/repo']).toEqual({
      allowedTools: ['Bash(make:*)'],
      mcpServers: {},
    });
  });

  it('refuses to delete a HARBOR_HOME that is the home directory itself', async () => {
    await wireEverything();
    vi.stubEnv('HARBOR_HOME', home);
    vi.resetModules();

    const { runUninstall, uninstallExitCode } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(result.harborHome.removed).toBe(false);
    expect(result.harborHome.keptBecause).toMatch(/home directory/);
    expect(await exists(join(home, '.claude'))).toBe(true);
    expect(uninstallExitCode(result)).toBe(1);
  });

  it("keeps the local app's database and code, and deletes the rest of ~/.harbor", async () => {
    await wireEverything();
    const state = join(home, '.harbor', 'local');
    await mkdir(join(state, 'postgres'), { recursive: true });
    await writeFile(join(state, 'harbor.env'), 'HARBOR_DB_PASSWORD=x\n');
    await mkdir(join(home, '.harbor', 'server'), { recursive: true });

    const { runUninstall, uninstallExitCode, renderUninstall } = await import(
      '../commands/uninstall.js'
    );
    const result = await runUninstall();

    expect(await exists(join(state, 'postgres'))).toBe(true);
    expect(await exists(join(state, 'harbor.env'))).toBe(true);
    expect(await exists(join(home, '.harbor', 'server'))).toBe(true);
    expect(await exists(join(home, '.harbor', 'auth.json'))).toBe(false);
    expect(result.harborHome.removed).toBe(true);
    expect(result.harborHome.keptApp).toEqual(expect.arrayContaining(['local', 'server']));
    expect(uninstallExitCode(result)).toBe(0);
    expect(renderUninstall(result)).toMatch(/except the local app and your rules/);
  });

  it('loses nothing in a HARBOR_HOME pointed at a folder that is not a Harbor home', async () => {
    const projects = join(home, 'projects');
    await mkdir(join(projects, 'shop', 'src'), { recursive: true });
    await writeFile(join(projects, 'shop', 'src', 'index.ts'), 'export {};\n');
    await writeFile(join(projects, 'notes.md'), '# mine\n');
    await mkdir(join(projects, 'bin'), { recursive: true });
    await writeFile(join(projects, 'bin', 'deploy.sh'), 'echo mine\n');
    vi.stubEnv('HARBOR_HOME', projects);
    vi.resetModules();

    const { runUninstall, uninstallExitCode, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(await readFile(join(projects, 'shop', 'src', 'index.ts'), 'utf8')).toBe('export {};\n');
    expect(await readFile(join(projects, 'notes.md'), 'utf8')).toBe('# mine\n');
    expect(await readFile(join(projects, 'bin', 'deploy.sh'), 'utf8')).toBe('echo mine\n');
    expect(result.harborHome.removed).toBe(false);
    expect(result.harborHome.keptBecause).toMatch(/does not look like a Harbor folder/);
    expect(renderUninstall(result)).toMatch(/KEPT/);
    expect(uninstallExitCode(result)).toBe(1);
  });

  it("removes only Harbor's own files from a HARBOR_HOME it shares with other files", async () => {
    const shared = join(home, 'shared');
    await mkdir(join(shared, 'code'), { recursive: true });
    await writeFile(join(shared, 'code', 'app.ts'), 'mine\n');
    await writeFile(join(shared, 'notes.md'), '# mine\n');
    await writeFile(join(shared, 'auth.json'), '{"runnerToken":"x"}');
    await writeFile(join(shared, 'machine.json'), '{}');
    vi.stubEnv('HARBOR_HOME', shared);
    vi.resetModules();

    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(await exists(join(shared, 'auth.json'))).toBe(false);
    expect(await exists(join(shared, 'machine.json'))).toBe(false);
    expect(await exists(join(shared, 'locks'))).toBe(false);
    expect(await readFile(join(shared, 'code', 'app.ts'), 'utf8')).toBe('mine\n');
    expect(await readFile(join(shared, 'notes.md'), 'utf8')).toBe('# mine\n');
    expect(result.harborHome.removed).toBe(true);
    expect(result.harborHome.leftAlone).toEqual(['code', 'notes.md']);
    expect(renderUninstall(result)).toMatch(/left 2 items Harbor did not make/);
  });

  it('keeps the saved copies that undo needs, says where, and --purge removes them', async () => {
    await wireEverything();
    const harbor = join(home, '.harbor');
    await mkdir(join(harbor, 'versions', 'objects'), { recursive: true });
    await writeFile(join(harbor, 'versions', 'objects', 'abc'), 'the CLAUDE.md before\n');
    await mkdir(join(harbor, 'app', 'undo'), { recursive: true });
    await writeFile(join(harbor, 'app', 'undo', '1-ab.json'), '{}');
    await writeFile(join(harbor, 'app', 'journal.json'), '[]');

    const { runUninstall, uninstallExitCode, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(await readFile(join(harbor, 'versions', 'objects', 'abc'), 'utf8')).toBe('the CLAUDE.md before\n');
    expect(await exists(join(harbor, 'app', 'undo', '1-ab.json'))).toBe(true);
    expect(await exists(join(harbor, 'app', 'journal.json'))).toBe(false);
    expect(await exists(join(harbor, 'auth.json'))).toBe(false);
    expect(await exists(join(harbor, 'bin'))).toBe(false);
    expect(result.harborHome.removed).toBe(true);
    expect(result.harborHome.keptCopies).toEqual([join(harbor, 'versions'), join(harbor, 'app', 'undo')]);
    expect(uninstallExitCode(result)).toBe(0);
    const text = renderUninstall(result);
    expect(text).toMatch(/kept the copies of your files from before Harbor changed them/);
    expect(text).toMatch(/harbor uninstall --purge/);

    const purged = await runUninstall({ purge: true });
    expect(purged.harborHome.keptCopies).toEqual([]);
    expect(await exists(harbor)).toBe(false);
  });
});

describe('harbor logout', () => {
  it('removes the bearer the hooks actually read, not just auth.json', async () => {
    await wireEverything();
    const { runLogout } = await import('../commands/init.js');
    const result = await runLogout();

    const claude = await import('../providers/claude.js');
    const codex = await import('../providers/codex.js');
    const cursor = await import('../providers/cursor.js');

    expect(
      claude.readInstalledToken(await readFile(join(home, '.claude.json'), 'utf8'))
    ).toBeNull();
    expect(
      codex.hasMcpServer(await readFile(join(home, '.codex', 'config.toml'), 'utf8'))
    ).toBe(false);
    expect(
      cursor.hasMcpServer(await readFile(join(home, '.cursor', 'mcp.json'), 'utf8'))
    ).toBe(false);
    expect(result.browserCredential).toBe(true);
    expect(result.agentConfigs).toHaveLength(3);
    expect(result.failures).toEqual([]);
  });

  it('is a logout and not an uninstall: the hooks stay', async () => {
    await wireEverything();
    const { runLogout } = await import('../commands/init.js');
    await runLogout();

    const claude = await import('../providers/claude.js');
    expect(
      claude.readInstalledHooks(await readFile(join(home, '.claude', 'settings.json'), 'utf8'))
        .installed
    ).toBe(true);
    expect(await exists(join(home, '.harbor', 'bin', 'session-context.mjs'))).toBe(true);
  });

  it('reports a config it could not clear instead of going quiet', async () => {
    await wireEverything();
    await writeFile(
      join(home, '.cursor', 'mcp.json'),
      '{\n  // from my dotfiles\n  "mcpServers": {\n    "harbor": {\n      "url": "https://mcp/",\n      "headers": { "Authorization": "Bearer cursor-jwt" }\n    }\n  }\n}\n'
    );

    const { runLogout, renderLogout } = await import('../commands/init.js');
    const result = await runLogout();

    // A bearer we failed to remove is the one fact this command may never be
    // quiet about: the machine is still signed in, whatever the headline says.
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.path).toContain('mcp.json');
    expect(renderLogout(result)).toContain('still holds a live workspace token');
  });

  it('says nothing was there rather than claiming a removal', async () => {
    const { runLogout, renderLogout } = await import('../commands/init.js');
    const result = await runLogout();
    expect(result).toEqual({
      browserCredential: false,
      agentConfigs: [],
      failures: [],
      revocations: [],
    });
    expect(renderLogout(result)).toContain('Nothing to sign out of');
    // Nothing to cancel, so nothing is sent anywhere.
    expect(calls).toEqual([]);
  });
});

describe('logout and uninstall cancel credentials on the server', () => {
  const API = 'https://api.example/v1';

  it('logout cancels the sign-in and every key, each by itself, before deleting', async () => {
    await wireEverything();
    const { runLogout, renderLogout } = await import('../commands/init.js');
    const result = await runLogout();

    expect(calls.map(({ method, url, bearer }) => ({ method, url, bearer }))).toEqual(
      expect.arrayContaining([
        { method: 'POST', url: `${API}/auth/runner-token/revoke`, bearer: 'runner-jwt' },
        { method: 'DELETE', url: `${API}/mcp-proxy/setup/token`, bearer: 'claude-jwt' },
        { method: 'DELETE', url: `${API}/mcp-proxy/setup/token`, bearer: 'codex-jwt' },
        { method: 'DELETE', url: `${API}/mcp-proxy/setup/token`, bearer: 'cursor-jwt' },
      ])
    );
    expect(calls).toHaveLength(4);
    // Asked while the credentials were still on disk.
    expect(calls.every((call) => call.authFileExisted)).toBe(true);

    expect(result.revocations.map((r) => [r.credential, r.outcome])).toEqual([
      ['sign-in', 'revoked'],
      ['claude', 'revoked'],
      ['codex', 'revoked'],
      ['cursor', 'revoked'],
    ]);
    expect(renderLogout(result)).toContain('cancelled them on its side too');
    // The --json result names credentials; it never carries one.
    expect(JSON.stringify(result.revocations)).not.toMatch(/-jwt/);
  });

  it('still deletes everything locally when Harbor cannot be reached, and says until when', async () => {
    await wireEverything();
    // A key that carries an expiry, so the warning can say when it stops.
    const exp = Math.floor(Date.parse('2027-10-08T00:00:00Z') / 1000);
    const claims = Buffer.from(JSON.stringify({ exp })).toString('base64url');
    const claude = await import('../providers/claude.js');
    await claude.installMcpServer({ mcpUrl: 'https://mcp/', token: `h.${claims}.s` });
    answer = () => {
      throw new TypeError('fetch failed');
    };

    const { runLogout, renderLogout } = await import('../commands/init.js');
    const result = await runLogout();

    expect(result.browserCredential).toBe(true);
    expect(result.agentConfigs).toHaveLength(3);
    expect(await exists(join(home, '.harbor', 'auth.json'))).toBe(true);
    expect(await readFile(join(home, '.harbor', 'auth.json'), 'utf8')).toBe('');
    expect(result.revocations.every((r) => r.outcome === 'not-reached')).toBe(true);
    expect(result.revocations.find((r) => r.credential === 'claude')?.expiresOn).toBe(
      '2027-10-08'
    );

    const text = renderLogout(result);
    // The edition's own heading: the free copy says the app was not running.
    expect(text).toContain(UNREACHED_HEAD[0]);
    expect(text).toContain('the Claude key, until 2027-10-08');
  });

  it('reads a 401 as already gone, not as a warning', async () => {
    await wireEverything();
    answer = () => new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });

    const { runLogout, renderLogout } = await import('../commands/init.js');
    const result = await runLogout();

    expect(result.revocations.every((r) => r.outcome === 'already-gone')).toBe(true);
    expect(renderLogout(result)).not.toContain('could not be reached');
  });

  it('uninstall cancels them before ~/.harbor is deleted', async () => {
    await wireEverything();
    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall({ home });

    expect(calls).toHaveLength(4);
    expect(calls.every((call) => call.authFileExisted)).toBe(true);
    expect(result.harborHome.removed).toBe(true);
    expect(result.revocations.every((r) => r.outcome === 'revoked')).toBe(true);
    expect(renderUninstall(result)).toContain('cancelled them on its side too');
  });
});

describe("uninstall and Harbor's plugins", () => {
  it('names the Claude Code plugin as left in place, with the command that removes it', async () => {
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'harbor@harbor': true } })
    );
    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(result.plugins).toEqual([{ agent: 'claude', key: 'harbor@harbor' }]);
    expect(renderUninstall(result)).toContain('claude plugin uninstall harbor@harbor');
  });

  it("names the Codex plugin from Codex's config.toml, with Codex's command", async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(
      join(home, '.codex', 'config.toml'),
      '[plugins."harbor@acme"]\nenabled = true\n'
    );
    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(result.plugins).toEqual([{ agent: 'codex', key: 'harbor@acme' }]);
    expect(renderUninstall(result)).toContain('the Harbor plugin in Codex (harbor@acme)');
    expect(renderUninstall(result)).toContain('codex plugin remove harbor@acme');
  });

  it('says nothing about a plugin that is not enabled', async () => {
    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();
    expect(result.plugins).toEqual([]);
    expect(renderUninstall(result)).not.toContain('plugin');
  });
});

describe('the original-mode record', () => {
  it("records only this home's files, so another home's paths never land in it", async () => {
    const { noteOriginalMode, originalModesFile } = await import('../file-modes.js');
    const outside = join(await mkdtemp(join(tmpdir(), 'harbor-other-home-')), 'settings.json');
    await writeFile(outside, '{}', { mode: 0o644 });
    const inside = join(home, 'mine.json');
    await writeFile(inside, '{}', { mode: 0o644 });

    await noteOriginalMode(outside);
    await noteOriginalMode(inside);

    const recorded = JSON.parse(await readFile(originalModesFile(), 'utf8')) as Record<string, number>;
    expect(recorded).toEqual({ [inside]: 0o644 });
    await rm(dirname(outside), { recursive: true, force: true });
  });
});

describe('modes after a teardown that failed', () => {
  it("keeps a file Harbor could not clean at 0600, with the bearer still in it", async () => {
    const claudeJson = join(home, '.claude.json');
    await writeFile(claudeJson, JSON.stringify({ theme: 'dark' }), { mode: 0o644 });
    const hooksJsonPath = join(home, '.codex', 'hooks.json');
    await mkdir(dirname(hooksJsonPath), { recursive: true });
    await writeFile(hooksJsonPath, '{}', { mode: 0o644 });
    await wireEverything();
    // Claude's teardown now fails: its settings.json cannot be parsed.
    await writeFile(join(home, '.claude', 'settings.json'), '{ "hooks": ');

    const { runUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(result.agents.find((a) => a.agent === 'claude')?.error).toBeTruthy();
    expect((await stat(claudeJson)).mode & 0o777).toBe(0o600);
    expect(await readFile(claudeJson, 'utf8')).toContain('claude-jwt');
    // An agent that came back clean still gets its mode back.
    expect((await stat(hooksJsonPath)).mode & 0o777).toBe(0o644);
  });
});

describe('a provider write into another home', () => {
  it('writes nothing outside that home, not even the mode record', async () => {
    const { readdir } = await import('node:fs/promises');
    // Files only: every config write takes its cross-process lock under
    // `~/.harbor/locks/`, and that empty directory is the lock's, not a record.
    const listAll = async (dir: string): Promise<string[]> => {
      const out: string[] = [];
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...(await listAll(path)));
        else out.push(path);
      }
      return out;
    };
    const other = await mkdtemp(join(tmpdir(), 'harbor-provider-home-'));
    await writeFile(join(other, '.claude.json'), '{}', { mode: 0o644 });
    const before = await listAll(home);

    const claude = await import('../providers/claude.js');
    await claude.installMcpServer({ mcpUrl: 'https://mcp/', token: 'jwt', home: other });

    // Harbor's own home (HOME and HARBOR_HOME here) gained no file.
    expect(await listAll(home)).toEqual(before);
    expect(await readFile(join(other, '.claude.json'), 'utf8')).toContain('jwt');
    await rm(other, { recursive: true, force: true });
  });
});

describe('what uninstall and logout used to leave behind (2026-10-29)', () => {
  const API = 'https://api.example/v1';

  /** `init` in a bound repo, then `claude mcp remove harbor -s user` by hand. */
  async function onlyTheRepoCopyLeft(): Promise<void> {
    await wireEverything();
    const claude = await import('../providers/claude.js');
    await claude.installProjectOrigin({
      repoPath: '/Users/x/src/repo',
      originUrl: 'https://github.com/acme/repo',
    });
    const path = join(home, '.claude.json');
    const root = JSON.parse(await readFile(path, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    delete root.mcpServers.harbor;
    await writeFile(path, JSON.stringify(root, null, 2));
    expect(claude.readInstalledToken(await readFile(path, 'utf8'))).toBeNull();
    expect(claude.readEveryInstalledToken(await readFile(path, 'utf8'))).toEqual(['claude-jwt']);
  }

  it("uninstall takes a repo's copy of the bearer off, and cancels it, with the user entry already gone", async () => {
    await onlyTheRepoCopyLeft();
    const { runUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    const claude = await import('../providers/claude.js');
    const after = await readFile(join(home, '.claude.json'), 'utf8');
    expect(claude.readEveryInstalledToken(after)).toEqual([]);
    expect(after).not.toContain('claude-jwt');
    expect(result.agents.find((row) => row.agent === 'claude')?.mcp).toBe('removed');
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'DELETE', url: `${API}/mcp-proxy/setup/token`, bearer: 'claude-jwt' })
    );
  });

  it("logout takes a repo's copy of the bearer off too", async () => {
    await onlyTheRepoCopyLeft();
    const { runLogout } = await import('../commands/init.js');
    const result = await runLogout();

    const claude = await import('../providers/claude.js');
    expect(claude.readEveryInstalledToken(await readFile(join(home, '.claude.json'), 'utf8'))).toEqual([]);
    expect(result.agentConfigs).toContain(join(home, '.claude.json'));
    expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', bearer: 'claude-jwt' }));
  });

  it('cancels each distinct Claude key once, not once per repo', async () => {
    await wireEverything();
    const claude = await import('../providers/claude.js');
    for (const repo of ['/Users/x/src/a', '/Users/x/src/b']) {
      await claude.installProjectOrigin({ repoPath: repo, originUrl: `https://github.com/acme/${repo.slice(-1)}` });
    }
    const { runUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall();

    expect(calls.filter((call) => call.bearer === 'claude-jwt')).toHaveLength(1);
    expect(result.revocations.filter((r) => r.credential === 'claude')).toHaveLength(1);
  });

  it('names the global `harbor` command `init` offered, and the command that removes it, last', async () => {
    await wireEverything();
    const npmRoot = join(home, 'npm-global', 'lib', 'node_modules');
    await mkdir(join(npmRoot, CLI_PACKAGE), { recursive: true });
    await writeFile(join(npmRoot, CLI_PACKAGE, 'package.json'), JSON.stringify({ name: CLI_PACKAGE }));
    const asked: string[] = [];
    const capture = async (command: string, args: readonly string[]): Promise<string | null> => {
      asked.push([command, ...args].join(' '));
      return `${npmRoot}\n`;
    };

    const { runUninstall, renderUninstall, uninstallExitCode } = await import('../commands/uninstall.js');
    const result = await runUninstall({ capture, platform: 'darwin' });

    expect(asked).toEqual(['npm root -g']);
    expect(result.globalPackage).toBe(join(npmRoot, CLI_PACKAGE));
    const text = renderUninstall(result);
    expect(text.trimEnd().endsWith(`npm uninstall -g ${CLI_PACKAGE}`)).toBe(true);
    // A step left for the person is not a failure of this one.
    expect(uninstallExitCode(result)).toBe(0);
  });

  it('says nothing about a global command when npm has none, or there is no npm', async () => {
    await wireEverything();
    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const npmRoot = join(home, 'empty-npm-root');
    await mkdir(npmRoot, { recursive: true });

    const none = await runUninstall({ capture: async () => npmRoot, platform: 'darwin' });
    expect(none.globalPackage).toBeNull();
    expect(renderUninstall(none)).not.toContain('npm uninstall');

    const noNpm = await runUninstall({ capture: async () => null, platform: 'darwin' });
    expect(noNpm.globalPackage).toBeNull();
  });

  it("names a repo's committed cloud-agent files, and leaves them", async () => {
    await wireEverything();
    const repo = await mkdtemp(join(tmpdir(), 'harbor-cloud-repo-'));
    vi.stubEnv('PATH', REAL_PATH);
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-q', repo]);
    await mkdir(join(repo, '.harbor'), { recursive: true });
    await writeFile(join(repo, '.harbor', 'repo.json'), '{}');
    await mkdir(join(repo, 'src'), { recursive: true });

    const { runUninstall, renderUninstall } = await import('../commands/uninstall.js');
    const result = await runUninstall({ cwd: join(repo, 'src'), capture: async () => null });

    expect(result.cloudAgentRepo).not.toBeNull();
    expect(renderUninstall(result)).toContain('`harbor init --repo` wrote for cloud');
    expect(await exists(join(repo, '.harbor', 'repo.json'))).toBe(true);
    await rm(repo, { recursive: true, force: true });
  });
});
