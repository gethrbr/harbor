import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENDPOINTS = {
  apiUrl: 'http://localhost:8100/v1',
  mcpUrl: 'http://localhost:8101/mcp',
  webUrl: 'http://localhost:5174',
};
import { CLI_PACKAGE } from '../cli-package.js';
const ORIGIN = 'https://github.com/acme/api';

const seam = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  listRepoBindings: vi.fn(),
  createRepoBinding: vi.fn(),
  postSyncReport: vi.fn(),
}));

// The machine report `init` posts as it finishes. Mocked so no test here reaches
// a real server with it.
vi.mock('../sync-report.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sync-report.js')>();
  return { ...actual, postSyncReport: seam.postSyncReport };
});

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return {
    ...actual,
    // `login` asks the server whether the stored token is still live before reusing it.
    listWorkspaces: vi.fn(async () => []),
    mintMcpToken: vi.fn(async (_a: string, _b: string, _c: string, provider: string) => ({
      token: `mcp-${provider}`,
      expiresIn: '90d',
      connectionId: `conn_${provider}`,
    })),
    listSpaces: seam.listSpaces,
    listRepoBindings: seam.listRepoBindings,
    createRepoBinding: seam.createRepoBinding,
  };
});

let home: string;
let cwd: string;

// `init` sends the origin as git reports it; the server normalises.
const binding = (spaceName: string | null) => ({
  id: 'rb_1',
  originUrl: ORIGIN,
  displayName: 'acme/api',
  syncEnabled: true,
  spaceId: spaceName ? 'p_x' : null,
  spaceName,
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-init-space-'));
  cwd = await mkdtemp(join(tmpdir(), 'harbor-init-space-repo-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  // Only the system folders, so init never finds an agent installed on this
  // machine (a real `gemini` in /opt/homebrew/bin would be wired too).
  if (process.platform !== 'win32') vi.stubEnv('PATH', '/usr/bin:/bin');
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd });

  await mkdir(join(home, '.harbor'), { recursive: true });
  await writeFile(
    join(home, '.harbor', 'auth.json'),
    JSON.stringify({
      runnerToken: 'runner-jwt',
      workspaceId: 'ws_acme',
      workspaceName: 'Acme',
      apiUrl: ENDPOINTS.apiUrl,
      signedInAt: '2026-09-30T10:00:00.000Z',
    }),
    { mode: 0o600 }
  );
  seam.listSpaces.mockReset();
  seam.listRepoBindings.mockReset();
  seam.createRepoBinding.mockReset();
  seam.postSyncReport.mockReset();
  seam.listRepoBindings.mockResolvedValue([]);
  seam.postSyncReport.mockResolvedValue({ kind: 'ok', machines: 1 });
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

// Claude only: the codex, cursor and copilot probes shell out, and this file is
// about the binding, not the agents.
const run = async (
  extra: { cwd?: string } = {}
) => {
  const { runInit, renderInit } = await import('../commands/init.js');
  const result = await runInit({
    cwd: extra.cwd ?? cwd,
    endpoints: ENDPOINTS,
    codex: false,
    cursor: false,
    copilot: false,
  });
  return { result, out: renderInit(result) };
};

describe('init binds the repo into a Space', () => {
  it('picks the only Space without asking, and says so', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    const { result, out } = await run();

    expect(seam.createRepoBinding).toHaveBeenCalledTimes(1);
    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({
      originUrl: ORIGIN,
      spaceId: 'p_general',
    });
    expect(result.boundSpace).toBe('General');
    expect(out).toContain(`  this repo   ${ORIGIN} is on, Space "General"`);
    expect(out).not.toContain('in no Space');
  });

  it('binds at workspace scope when the workspace has no Space', async () => {
    seam.listSpaces.mockResolvedValue([]);
    seam.createRepoBinding.mockResolvedValue(binding(null));
    const { result, out } = await run();

    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({ originUrl: ORIGIN });
    expect(result.boundSpace).toBeNull();
    expect(out).toContain(`  this repo   ${ORIGIN} is on, in no Space yet`);
    // On, but nothing it learns can go live: the summary says so and what makes one.
    expect(out.replace(/\s+/g, ' ')).toContain('so what its sessions learn waits in Review');
    expect(out).not.toContain('Your Spaces:');
  });

  it('with several Spaces and no terminal, leaves the repo off and prints the command that picks', async () => {
    // vitest's stdin is not a TTY, which is the agent / `--json` / piped case.
    seam.listSpaces.mockResolvedValue([
      { id: 'p_general', name: 'General' },
      { id: 'p_api', name: 'API' },
    ]);
    seam.createRepoBinding.mockResolvedValue(binding(null));
    const { result, out } = await run();

    expect(seam.createRepoBinding).not.toHaveBeenCalled();
    expect(result.boundRepo).toBeNull();
    expect(result.repoOff).toBe('needs-space');
    expect(result.spaceChoices).toEqual(['General', 'API']);
    const flat = out.replace(/\s+/g, ' ');
    expect(out).toContain('  this repo   off until you pick its Space, see below');
    expect(flat).toContain('"Acme" has 2 Spaces and there was no terminal to ask');
    expect(flat).toContain('Your Spaces: "General", "API".');
    expect(flat).not.toContain('waits in Review');
    // The line it prints must run on this machine: `harbor` where it is installed,
    // `npx harborloop` after an agent ran `npx harborloop init` and installed none.
    const { renderInit } = await import('../commands/init.js');
    const withCommand = (kind: 'present' | 'missing'): string =>
      renderInit({ ...result, harborCommand: { kind } }).replace(/\s+/g, ' ');
    expect(withCommand('present')).toContain('`harbor bind --space "<Space>"`');
    expect(withCommand('missing')).toContain(`\`npx ${CLI_PACKAGE} bind --space "<Space>"\``);
  });

  // The Spaces are listed for an existing binding only to ask whether this person
  // is in its Space (below), never to ask which Space it is.
  it('leaves an existing binding alone and asks no Space question for it', async () => {
    seam.listRepoBindings.mockResolvedValue([binding('Platform')]);
    seam.listSpaces.mockResolvedValue([{ id: 'p_x', name: 'Platform' }]);
    const { result, out } = await run();

    expect(seam.createRepoBinding).not.toHaveBeenCalled();
    expect(result.boundSpace).toBe('Platform');
    expect(result.notInSpace).toBeNull();
    expect(out).toContain('Space "Platform"');
    expect(out).not.toContain("You're not in");
  });


  // The knowledge scan lists the repos in ~/.harbor/repos.json as connected. `harbor local` runs
  // init in the person's repo, so the app must show that repo before its first agent session.
  it('puts the repo it bound in this Mac registry, and leaves an unbound repo out', async () => {
    const { readRepoRegistry } = await import('../repos.js');
    const { realpathSync } = await import('node:fs');
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    await run();
    const entries = await readRepoRegistry();
    expect(entries.map((e) => [e.originUrl, realpathSync(e.path)])).toEqual([[ORIGIN, realpathSync(cwd)]]);

    await rm(join(home, '.harbor', 'repos.json'));
    seam.listSpaces.mockResolvedValue([
      { id: 'p_general', name: 'General' },
      { id: 'p_api', name: 'API' },
    ]);
    seam.createRepoBinding.mockClear();
    await run();
    expect(await readRepoRegistry()).toEqual([]);
  });

  it('prints how long it took', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    const { result, out } = await run();

    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(out).toMatch(/\n {2}took {8}\d+\.\d s/);
  });
});


describe('what init says outside a repo, and what it reports', () => {

  it('outside a git repo, says where the work goes when the workspace sends it to a Space', async () => {
    seam.listRepoBindings.mockResolvedValue([
      binding('API'),
      {
        id: 'rb_outside',
        originUrl: 'https://outside-repos.harbor.invalid',
        displayName: null,
        spaceId: 'p_research',
        spaceName: 'Research',
      },
    ]);
    const bare = await mkdtemp(join(tmpdir(), 'harbor-init-space-bare-'));
    try {
      const { result, out } = await run({ cwd: bare });

      expect(result.outsideRepos).toBe('on');
      expect(result.outsideReposSpace).toBe('Research');
      expect(out).toContain('  this repo   none: this folder isn\'t a repo, so work here goes to the "Research" Space');
      // One repo is on; the reserved binding is not counted as a repo.
      expect(out).toContain('  other repos 1 more on;');
      expect(out.replace(/\s+/g, ' ')).toContain(
        'Harbor is set up. This folder isn\'t a repo, so work here goes to the "Research" Space.'
      );
      expect(out).not.toContain('harbor.invalid');
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  it('in the home folder itself, says it stays off and where the folders inside it go', async () => {
    seam.listRepoBindings.mockResolvedValue([
      {
        id: 'rb_outside',
        originUrl: 'https://outside-repos.harbor.invalid',
        displayName: null,
        spaceId: 'p_research',
        spaceName: 'Research',
      },
    ]);
    const { result, out } = await run({ cwd: home });

    expect(result.outsideRepos).toBe('home');
    expect(out).toContain('  this repo   none: your home folder stays off; folders inside it go to the "Research" Space');
    expect(out.replace(/\s+/g, ' ')).toContain(
      'Harbor stays off in your home folder; folders inside it go to the "Research" Space.'
    );
    expect(out).not.toContain('work here goes to');
  });

  it('reports this machine as it finishes, so Get started can tick before the first session', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    const { result } = await run();

    expect(seam.postSyncReport).toHaveBeenCalledTimes(1);
    expect(seam.postSyncReport.mock.calls[0]![0]).toMatchObject({
      apiBase: ENDPOINTS.apiUrl,
      workspaceId: 'ws_acme',
      bearerToken: 'runner-jwt',
    });
    expect(result.machineReported).toBe(true);
  });

  it('finishes the install when the report does not land', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    seam.postSyncReport.mockResolvedValue({ kind: 'error', status: 'network', message: 'down' });
    const { result } = await run();

    expect(result.machineReported).toBe(false);
    expect(result.boundRepo).toBe(ORIGIN);
  });

  it('closes with what to do next: a new session in this repo, and the line it will show', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    const { out } = await run();

    expect(out.startsWith('Harbor is set up. Workspace "Acme".')).toBe(true);
    expect(out.replace(/\s+/g, ' ')).toContain(
      'Next: open a new Claude Code session in this repo, and restart any that is already open. On your first prompt, Harbor shows a line that starts with ⚓.'
    );
    expect(out).toContain('  other repos off until you run `harbor bind` inside them');
  });

  it('names who shows the line when an agent without one was wired too', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    const { result } = await run();
    const { renderInit } = await import('../commands/init.js');
    const claude = result.installs[0]!;
    const out = renderInit({ ...result, installs: [claude, { ...claude, agent: 'copilot' }] });

    expect(out.replace(/\s+/g, ' ')).toContain(
      'Next: open a new Claude Code or Copilot session in this repo, and restart any that is already open. In Claude Code, your first prompt shows a line that starts with ⚓.'
    );
  });

  // VS Code starts the MCP server only when the person does, so beside Copilot the
  // closing line says how, and without Copilot it says nothing about VS Code.
  it('tells a Copilot install to start the MCP server once in VS Code', async () => {
    seam.listSpaces.mockResolvedValue([{ id: 'p_general', name: 'General' }]);
    seam.createRepoBinding.mockResolvedValue(binding('General'));
    const { result } = await run();
    const { renderInit } = await import('../commands/init.js');
    const claude = result.installs[0]!;
    const sentence = 'In VS Code, start the harbor MCP server once: MCP: List Servers, harbor, Start Server.';

    const withCopilot = renderInit({ ...result, installs: [claude, { ...claude, agent: 'copilot' }] });
    expect(withCopilot.replace(/\s+/g, ' ')).toContain(sentence);
    expect(renderInit(result)).not.toContain('VS Code');
  });
});

describe('the Space question', () => {
  const SPACES = [
    { id: 'p_general', name: 'General' },
    { id: 'p_api', name: 'API' },
  ];

  function terminal() {
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk: Buffer) => {
      printed += chunk.toString('utf8');
    });
    return { io: { input, output, terminal: true }, input, printed: () => printed };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('takes the number typed', async () => {
    const { pickSpace } = await import('../commands/init.js');
    const t = terminal();
    const answer = pickSpace(SPACES, true, t.io);
    t.input.write('2\r');

    expect(await answer).toEqual({ id: 'p_api', name: 'API' });
  });

  it('stops init on Ctrl+C, with 130, instead of binding at workspace scope', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { pickSpace } = await import('../commands/init.js');
    const t = terminal();
    const answer = pickSpace(SPACES, true, t.io);
    t.input.write('\x03');
    await answer;

    expect(exit).toHaveBeenCalledWith(130);
    expect(t.printed()).toContain('Stopped. Harbor was not turned on in this repo.');
  });

  it('still reads a closed stdin as no answer, which is workspace scope', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { pickSpace } = await import('../commands/init.js');
    const t = terminal();
    const answer = pickSpace(SPACES, true, t.io);
    t.input.end();

    expect(await answer).toBeNull();
    expect(exit).not.toHaveBeenCalled();
  });
});

