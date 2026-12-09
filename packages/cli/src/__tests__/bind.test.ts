import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type RepoBinding } from '../api.js';

const ENDPOINTS = {
  apiUrl: 'http://localhost:8100/v1',
  mcpUrl: 'http://localhost:8101/mcp',
  webUrl: 'http://localhost:5174',
};
const ORIGIN = 'https://github.com/acme/api';
const GENERAL = { id: 'p_general', name: 'General' };
const API = { id: 'p_api', name: 'API' };

const seam = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  createSpace: vi.fn(),
  listRepoBindings: vi.fn(),
  createRepoBinding: vi.fn(),
  updateRepoBinding: vi.fn(),
  importRepoRules: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return {
    ...actual,
    listSpaces: seam.listSpaces,
    createSpace: seam.createSpace,
    listRepoBindings: seam.listRepoBindings,
    createRepoBinding: seam.createRepoBinding,
    updateRepoBinding: seam.updateRepoBinding,
    importRepoRules: seam.importRepoRules,
  };
});

const binding = (space: { id: string; name: string } | null): RepoBinding => ({
  id: 'rb_1',
  originUrl: ORIGIN,
  displayName: 'acme/api',
  spaceId: space?.id ?? null,
  spaceName: space?.name ?? null,
});

let home: string;
let cwd: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-bind-'));
  cwd = await mkdtemp(join(tmpdir(), 'harbor-bind-repo-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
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
      signedInAt: '2026-10-18T10:00:00.000Z',
    }),
    { mode: 0o600 }
  );
  for (const fn of Object.values(seam)) fn.mockReset();
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

/** The server's list before the bind, then after it. */
function bindings(before: RepoBinding[], after: RepoBinding[]): void {
  seam.listRepoBindings.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
}

const bind = async (
  opts: {
    space?: string;
    interactive?: boolean;
    io?: unknown;
    importRules?: boolean;
    confirmRulesImport?: (files: readonly string[]) => Promise<boolean | null>;
  } = {}
) => {
  const { runBind, renderBind } = await import('../commands/bind.js');
  const result = await runBind({
    cwd,
    endpoints: ENDPOINTS,
    interactive: opts.interactive ?? false,
    ...(opts.space ? { space: opts.space } : {}),
    ...(opts.io ? { io: opts.io as never } : {}),
    ...(opts.importRules === undefined ? {} : { importRules: opts.importRules }),
    ...(opts.confirmRulesImport ? { confirmRulesImport: opts.confirmRulesImport } : {}),
  });
  return { result, out: renderBind(result) };
};

async function commit(path: string, content: string): Promise<void> {
  await writeFile(join(cwd, path), content);
  execFileSync('git', ['add', '--', path], { cwd });
  execFileSync(
    'git',
    [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '-q', '-m', path,
    ],
    { cwd }
  );
}

/** A terminal the test types into, answering each question as it is printed. */
function terminal(...answers: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk: Buffer) => {
    printed += chunk.toString('utf8');
    if (/(?:> |: )$/.test(printed) && answers.length > 0) input.write(`${answers.shift()}\r`);
  });
  return { io: { input, output, terminal: true }, printed: () => printed };
}

describe('harbor bind on a repo nobody bound yet', () => {
  it('puts it in the only Space without asking, the way init does', async () => {
    bindings([], [binding(GENERAL)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createRepoBinding.mockResolvedValue(binding(GENERAL));

    const { result, out } = await bind();

    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({
      originUrl: ORIGIN,
      spaceId: 'p_general',
    });
    expect(result.spaceName).toBe('General');
    expect(out).toContain(`Harbor is on in ${ORIGIN}, Space "General".`);
    expect(out).toContain('1 repo in this workspace has Harbor on.');
    expect(out).not.toContain('waits in Review');
  });

  it('with several Spaces and nobody to ask, turns nothing on and names the command that does', async () => {
    seam.listRepoBindings.mockResolvedValue([]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);
    const { runBind } = await import('../commands/bind.js');

    const run = (command?: string) =>
      runBind({
        cwd,
        endpoints: ENDPOINTS,
        interactive: false,
        ...(command ? { command } : {}),
      });

    await expect(run()).rejects.toMatchObject({
      name: 'SpaceNeededError',
      message: [
        `Harbor was not turned on in ${ORIGIN}: this workspace has 2 Spaces, and there was no terminal to ask which one this repo belongs to.`,
        'Your Spaces: "General", "API".',
        'Run it again with the right one: harbor bind --space "<Space>"',
      ].join('\n'),
    });
    // From an npx cache there may be no `harbor`: the line must still run.
    await expect(run('npx harborloop')).rejects.toThrow(
      'npx harborloop bind --space "<Space>"'
    );
    expect(seam.createRepoBinding).not.toHaveBeenCalled();
  });

  it('with several Spaces on a terminal, asks which one', async () => {
    bindings([], [binding(API)]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);
    seam.createRepoBinding.mockResolvedValue(binding(API));
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = bind({ interactive: true, io: { input, output, terminal: true } });
    // The question is asked after two awaited API calls; answer once it is up.
    await new Promise((resolve) => output.once('data', resolve));
    input.write('2\r');

    const { out } = await pending;

    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({ originUrl: ORIGIN, spaceId: 'p_api' });
    expect(out).toContain('Space "API"');
  });

  it('asks even with one Space on a terminal, and Enter keeps it', async () => {
    bindings([], [binding(GENERAL)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createRepoBinding.mockResolvedValue(binding(GENERAL));
    const t = terminal('');

    await bind({ interactive: true, io: t.io });

    expect(t.printed()).toContain('  1) General\n  2) a new Space\n  Enter) General');
    expect(seam.createSpace).not.toHaveBeenCalled();
    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({ originUrl: ORIGIN, spaceId: 'p_general' });
  });

  it('makes a new Space by name and binds the repo into it', async () => {
    const SHOP = { id: 'p_shop', name: 'Shop' };
    bindings([], [binding(SHOP)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createSpace.mockResolvedValue(SHOP);
    seam.createRepoBinding.mockResolvedValue(binding(SHOP));
    const t = terminal('2', ' Shop ');

    const { out } = await bind({ interactive: true, io: t.io });

    expect(seam.createSpace.mock.calls[0]![3]).toBe('Shop');
    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({ originUrl: ORIGIN, spaceId: 'p_shop' });
    expect(out).toContain('Space "Shop"');
  });

  it('takes the Space a new name already is, without making a second', async () => {
    bindings([], [binding(GENERAL)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createRepoBinding.mockResolvedValue(binding(GENERAL));

    await bind({ interactive: true, io: terminal('2', 'general').io });

    expect(seam.createSpace).not.toHaveBeenCalled();
    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({ originUrl: ORIGIN, spaceId: 'p_general' });
  });


  it('takes a Space by name with --space', async () => {
    bindings([], [binding(API)]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);
    seam.createRepoBinding.mockResolvedValue(binding(API));

    await bind({ space: 'api' });

    expect(seam.createRepoBinding.mock.calls[0]![3]).toEqual({ originUrl: ORIGIN, spaceId: 'p_api' });
  });

  it('names the Spaces there are when --space names none of them', async () => {
    seam.listRepoBindings.mockResolvedValue([]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);

    await expect(bind({ space: 'Mobile' })).rejects.toThrow(
      'No Space named "Mobile". Your Spaces: General, API'
    );
    expect(seam.createRepoBinding).not.toHaveBeenCalled();
  });
});

describe('harbor bind on a bound repo', () => {
  it('leaves it alone without --space, and never lists Spaces', async () => {
    bindings([binding(GENERAL)], [binding(GENERAL)]);

    const { result, out } = await bind();

    expect(seam.listSpaces).not.toHaveBeenCalled();
    expect(seam.createRepoBinding).not.toHaveBeenCalled();
    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
    expect(result.movedFrom).toBeNull();
    expect(out).toContain(`Harbor is already on in ${ORIGIN}, Space "General".`);
  });

  it('on a terminal asks again, and Enter keeps it where it is', async () => {
    bindings([binding(GENERAL)], [binding(GENERAL)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    const t = terminal('');

    const { result } = await bind({ interactive: true, io: t.io });

    expect(t.printed()).toContain('  1) General\n  2) a new Space\n  Enter) keep General');
    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
    expect(seam.createSpace).not.toHaveBeenCalled();
    expect(result.movedFrom).toBeNull();
  });

  it('on a terminal moves it into a new Space made by name', async () => {
    const SHOP = { id: 'p_shop', name: 'Shop' };
    bindings([binding(GENERAL)], [binding(SHOP)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createSpace.mockResolvedValue(SHOP);
    seam.updateRepoBinding.mockResolvedValue(binding(SHOP));

    const { result, out } = await bind({ interactive: true, io: terminal('2', 'Shop').io });

    expect(seam.updateRepoBinding.mock.calls[0]![4]).toEqual({ spaceId: 'p_shop' });
    expect(result.movedFrom).toEqual({ spaceName: 'General' });
    expect(out).toContain(`Moved ${ORIGIN} to Space "Shop" (it was in Space "General").`);
  });

  it('asks nothing for a repo in a Space this person cannot see', async () => {
    bindings([binding(API)], [binding(API)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    const t = terminal('1');

    await bind({ interactive: true, io: t.io });

    expect(t.printed()).toBe('');
    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
  });

  it('MOVES it with --space, and says where it was', async () => {
    bindings([binding(GENERAL)], [binding(API)]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);
    seam.updateRepoBinding.mockResolvedValue(binding(API));

    const { result, out } = await bind({ space: 'API' });

    expect(seam.updateRepoBinding).toHaveBeenCalledTimes(1);
    expect(seam.updateRepoBinding.mock.calls[0]![3]).toBe('rb_1');
    expect(seam.updateRepoBinding.mock.calls[0]![4]).toEqual({ spaceId: 'p_api' });
    expect(result.movedFrom).toEqual({ spaceName: 'General' });
    expect(out).toContain(`Moved ${ORIGIN} to Space "API" (it was in Space "General").`);
    expect(out).not.toContain('Already');
  });

  it('sends nothing when --space names the Space it is already in', async () => {
    bindings([binding(API)], [binding(API)]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);

    const { result, out } = await bind({ space: 'API' });

    expect(seam.updateRepoBinding).not.toHaveBeenCalled();
    expect(result.movedFrom).toBeNull();
    expect(out).toContain(`Harbor is already on in ${ORIGIN}, Space "API".`);
  });


  it('lets any other failure through as it is', async () => {
    seam.listRepoBindings.mockResolvedValue([binding(GENERAL)]);
    seam.listSpaces.mockResolvedValue([GENERAL, API]);
    seam.updateRepoBinding.mockRejectedValue(new ApiError('server', '500 from server', 500));

    await expect(bind({ space: 'API' })).rejects.toThrow('500 from server');
  });
});

describe('harbor bind sends the repo rules to review, as init does', () => {
  beforeEach(() => {
    seam.importRepoRules.mockResolvedValue({
      files: [
        { path: 'CLAUDE.md', status: 'imported', proposed: 3, alreadyKnown: 0, dismissedBefore: 0, failed: 0 },
      ],
    });
  });

  it('asks first, then sends to the new binding and says where they wait', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    bindings([], [binding(GENERAL)]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createRepoBinding.mockResolvedValue(binding(GENERAL));
    const confirm = vi.fn(async () => true);

    const { result, out } = await bind({ confirmRulesImport: confirm });

    expect(confirm).toHaveBeenCalledWith(['CLAUDE.md']);
    const [apiUrl, token, workspaceId, bindingId, files] = seam.importRepoRules.mock.calls[0]!;
    expect([apiUrl, token, workspaceId, bindingId]).toEqual([ENDPOINTS.apiUrl, 'runner-jwt', 'ws_acme', 'rb_1']);
    expect(files).toEqual([{ path: 'CLAUDE.md', content: '# Rules\n\n- Use pnpm.' }]);
    expect(result.rulesImport).toMatchObject({ proposed: 3 });
    expect(out).toContain('Rules: 3 rules from CLAUDE.md waiting in review: http://localhost:5174/review');
  });

  it('sends from a repo that was already bound', async () => {
    await commit('AGENTS.md', '# Agents\n\n- Run the tests.\n');
    bindings([binding(GENERAL)], [binding(GENERAL)]);

    await bind({ importRules: true });

    expect(seam.importRepoRules).toHaveBeenCalledTimes(1);
    expect(seam.importRepoRules.mock.calls[0]![3]).toBe('rb_1');
  });

  it('on the local edition neither asks nor sends unless --import-rules says so', async () => {
    await writeFile(
      join(home, '.harbor', 'auth.json'),
      JSON.stringify({
        runnerToken: 'runner-jwt',
        workspaceId: 'ws_acme',
        workspaceName: 'Acme',
        apiUrl: ENDPOINTS.apiUrl,
        signedInAt: '2026-10-18T10:00:00.000Z',
        edition: 'local',
      }),
      { mode: 0o600 }
    );
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    bindings([binding(GENERAL)], [binding(GENERAL)]);
    const confirm = vi.fn(async () => true);

    const { result } = await bind({ confirmRulesImport: confirm });

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport).toBeNull();
  });

  it('sends without asking on --import-rules', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    bindings([binding(GENERAL)], [binding(GENERAL)]);
    const confirm = vi.fn(async () => true);

    await bind({ importRules: true, confirmRulesImport: confirm });

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).toHaveBeenCalledTimes(1);
  });

  it('neither asks nor sends with --no-import-rules', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    bindings([binding(GENERAL)], [binding(GENERAL)]);
    const confirm = vi.fn(async () => true);

    const { result, out } = await bind({ importRules: false, confirmRulesImport: confirm });

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport).toBeNull();
    expect(out).not.toContain('Rules:');
  });

  it('sends nothing with nobody to ask (an agent shell, --json), and names its own command', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    bindings([binding(GENERAL)], [binding(GENERAL)]);

    const { result, out } = await bind({ interactive: false });

    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport?.notSent).toBe('no_terminal');
    expect(out).toContain(
      'Rules: CLAUDE.md not sent: no terminal to ask on. `harbor bind --import-rules` sends it'
    );
  });

  it('neither asks about nor sends a file the binding sent before', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    const sent = { ...binding(GENERAL), rulesImportedPaths: ['CLAUDE.md'] };
    bindings([sent], [sent]);
    const confirm = vi.fn(async () => true);

    const { out } = await bind({ confirmRulesImport: confirm });

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(out).toContain('Rules: CLAUDE.md sent to review before');
  });

  it('prints nothing about rules in a repo that commits none', async () => {
    bindings([binding(GENERAL)], [binding(GENERAL)]);

    const { result, out } = await bind({ importRules: true });

    expect(result.rulesImport).toBeNull();
    expect(out).not.toContain('Rules:');
  });

  it('finishes the bind and prints the reason when the send fails', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    bindings([binding(GENERAL)], [binding(GENERAL)]);
    seam.importRepoRules.mockRejectedValue(
      new ApiError('network', 'Could not reach http://localhost:8100/v1: ECONNREFUSED')
    );

    const { out } = await bind({ importRules: true });

    expect(out).toContain(`Harbor is already on in ${ORIGIN}, Space "General".`);
    expect(out).toContain('Rules: CLAUDE.md not sent: Could not reach');
  });
});

/**
 * A folder with no git remote has nothing to bind, and the error says what happens there
 * instead: its work goes to the Space the workspace chose for work outside a repo, or
 * nowhere until someone with manage rights picks one. The reserved binding is no repo, so it is not counted.
 */
describe('harbor bind and work outside a repo', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';
  const outsideBinding: RepoBinding = {
    id: 'rb_outside',
    originUrl: OUTSIDE,
    displayName: null,
    spaceId: 'p_research',
    spaceName: 'Research',
  };

  async function inFolderWithNoRemote(synced: Record<string, unknown>): Promise<unknown> {
    const plain = await mkdtemp(join(tmpdir(), 'harbor-bind-plain-'));
    try {
      await writeFile(
        join(home, '.harbor', 'synced-origins.json'),
        JSON.stringify({ apiBase: ENDPOINTS.apiUrl, ...synced })
      );
      const { runBind } = await import('../commands/bind.js');
      return await runBind({ cwd: plain, endpoints: ENDPOINTS, interactive: false }).catch((err: unknown) => err);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  }

  it('names who can turn such folders on when the workspace sends them nowhere', async () => {
    const err = await inFolderWithNoRemote({ origins: [ORIGIN] });
    expect(String((err as Error).message)).toMatch(
      /is not a git repo, so there is nothing to bind\.\nHarbor is off in folders that aren't a repo\. To turn it on here, make this folder a git repo with a first commit, then run `harbor bind`\.$/
    );
    expect(seam.listRepoBindings).not.toHaveBeenCalled();
  });

  it('says where the work goes when the workspace sends it to a Space', async () => {
    const err = await inFolderWithNoRemote({ origins: [ORIGIN, OUTSIDE], outsideReposSpace: 'Research' });
    expect(String((err as Error).message)).toContain(
      `Work in this folder goes to the "Research" Space, your choice for work outside a repo.`
    );
  });

  it('says the home folder stays off and names where the folders inside it go', async () => {
    await writeFile(
      join(home, '.harbor', 'synced-origins.json'),
      JSON.stringify({ apiBase: ENDPOINTS.apiUrl, origins: [ORIGIN, OUTSIDE], outsideReposSpace: 'Research' })
    );
    const { runBind } = await import('../commands/bind.js');
    const err = await runBind({ cwd: home, endpoints: ENDPOINTS, interactive: false }).catch((e: unknown) => e);

    expect(String((err as Error).message)).toMatch(
      /nothing to bind\.\nHarbor stays off in your home folder; folders inside it go to the "Research" Space\.$/
    );
  });

  it('keeps the Space name on the allowlist, and does not count the reserved binding as a repo', async () => {
    bindings([outsideBinding], [binding(GENERAL), outsideBinding]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createRepoBinding.mockResolvedValue(binding(GENERAL));

    const { result, out } = await bind();

    expect(result.originCount).toBe(1);
    expect(out).toContain('1 repo in this workspace has Harbor on.');
    const { readSyncedConfig } = await import('../state.js');
    expect(await readSyncedConfig()).toMatchObject({ origins: [ORIGIN, OUTSIDE], outsideReposSpace: 'Research' });
  });
});

describe('harbor bind in a repo with no remote', () => {
  beforeEach(() => {
    execFileSync('git', ['remote', 'remove', 'origin'], { cwd });
  });

  it('binds it on its first commit, named by its folder, and says so in words', async () => {
    await commit('notes.txt', 'hello\n');
    const root = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    const key = `https://local-repo.harbor.invalid/${root}`;
    const local: RepoBinding = { ...binding(GENERAL), originUrl: key, displayName: 'mine' };
    bindings([], [local]);
    seam.listSpaces.mockResolvedValue([GENERAL]);
    seam.createRepoBinding.mockResolvedValue(local);

    const { out } = await bind();

    const sent = seam.createRepoBinding.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent).toEqual({ originUrl: key, displayName: basename(cwd), spaceId: 'p_general' });
    // The folder's name and no more: its path never leaves this machine.
    expect(JSON.stringify(sent)).not.toContain(tmpdir());
    expect(out).toContain('Harbor is on in this repo (no git remote), Space "General".');
    const { readSyncedConfig } = await import('../state.js');
    expect((await readSyncedConfig())?.origins).toEqual([key]);
  });

  it('keeps the same key when a second commit lands', async () => {
    await commit('a.txt', 'a\n');
    const { repoOrigin } = await import('../origin.js');
    const first = repoOrigin(cwd);
    await commit('b.txt', 'b\n');
    expect(repoOrigin(cwd)).toBe(first);
    expect(first).toMatch(/^https:\/\/local-repo\.harbor\.invalid\/[0-9a-f]{40}$/);
  });

  it('before its first commit, says that a commit is the way in', async () => {
    const { runBind } = await import('../commands/bind.js');
    const err = await runBind({ cwd, endpoints: ENDPOINTS, interactive: false }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toBe(
      `${cwd} is a git repo with no commit yet, so there is nothing to bind. ` +
        'Make a first commit, then run `harbor bind` again.'
    );
    expect(seam.listRepoBindings).not.toHaveBeenCalled();
  });
});
