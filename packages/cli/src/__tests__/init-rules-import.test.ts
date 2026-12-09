import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api.js';
import { CLOUD_EDITION } from './_edition.js';

const ENDPOINTS = {
  apiUrl: 'http://localhost:8100/v1',
  mcpUrl: 'http://localhost:8101/mcp',
  webUrl: 'http://localhost:5174',
};
const ORIGIN = 'https://github.com/acme/api';

const seam = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  listRepoBindings: vi.fn(),
  createRepoBinding: vi.fn(),
  importRepoRules: vi.fn(),
}));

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
    importRepoRules: seam.importRepoRules,
  };
});

let home: string;
let cwd: string;

const BINDING = {
  id: 'rb_1',
  originUrl: ORIGIN,
  displayName: 'acme/api',
  syncEnabled: true,
  spaceId: 'p_general',
  spaceName: 'General',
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

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-init-rules-'));
  cwd = await mkdtemp(join(tmpdir(), 'harbor-init-rules-repo-'));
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
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.listRepoBindings.mockResolvedValue([BINDING]);
  seam.importRepoRules.mockResolvedValue({
    files: [
      {
        path: 'CLAUDE.md',
        status: 'imported',
        proposed: 3,
        alreadyKnown: 0,
        dismissedBefore: 0,
        failed: 0,
      },
    ],
  });
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

/** The person's answer to the question: yes unless a test says otherwise. */
const confirm = vi.fn<(files: readonly string[]) => Promise<boolean | null>>();

const run = async (importRules?: boolean) => {
  const { runInit, renderInit } = await import('../commands/init.js');
  const result = await runInit({
    cwd,
    endpoints: ENDPOINTS,
    codex: false,
    cursor: false,
    copilot: false,
    confirmRulesImport: confirm,
    ...(importRules === undefined ? {} : { importRules }),
  });
  return { result, out: renderInit(result) };
};

beforeEach(() => {
  confirm.mockReset();
  confirm.mockResolvedValue(true);
});

// The question flow is the cloud's: this build's `init` always signs in to the
// local app, which copies no rules file unless told to (`the local edition`
// below). `bind.test.ts` still covers the shared send path.
describe.runIf(CLOUD_EDITION)('init sends the repo rules to review', () => {
  it('asks first, then sends the committed CLAUDE.md and says where they wait', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');

    const { result, out } = await run();

    expect(confirm).toHaveBeenCalledWith(['CLAUDE.md']);
    expect(seam.importRepoRules).toHaveBeenCalledTimes(1);
    const [apiUrl, token, workspaceId, bindingId, files] = seam.importRepoRules.mock.calls[0]!;
    expect([apiUrl, token, workspaceId, bindingId]).toEqual([
      ENDPOINTS.apiUrl,
      'runner-jwt',
      'ws_acme',
      'rb_1',
    ]);
    expect(files).toEqual([{ path: 'CLAUDE.md', content: '# Rules\n\n- Use pnpm.' }]);
    expect(result.rulesImport).toMatchObject({ files: ['CLAUDE.md'], proposed: 3 });
    expect(out).toContain(
      '  rules       3 rules from CLAUDE.md waiting in review: http://localhost:5174/review'
    );
  });

  it('sends nothing, and prints nothing, when the repo commits no rules file', async () => {
    await writeFile(join(cwd, 'CLAUDE.md'), '# Untracked\n\n- Mine only.\n');

    const { result, out } = await run();

    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport).toBeNull();
    expect(out).not.toContain('  rules ');
  });

  it('neither asks nor sends with --no-import-rules', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');

    const { result } = await run(false);

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport).toBeNull();
  });

  it('sends nothing on a no, and says how to send later', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    confirm.mockResolvedValue(false);

    const { result, out } = await run();

    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport).toMatchObject({ files: ['CLAUDE.md'], notSent: 'declined' });
    expect(out).toContain(
      '  rules       CLAUDE.md not sent, as you chose. `harbor init --import-rules` sends it later'
    );
  });

  it('sends nothing when there is no terminal to ask on (an agent shell, CI, --json)', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    confirm.mockResolvedValue(null);

    const { result, out } = await run();

    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport?.notSent).toBe('no_terminal');
    expect(out).toContain(
      '  rules       CLAUDE.md not sent: no terminal to ask on. `harbor init --import-rules` sends it'
    );
  });

  it('sends without asking on --import-rules', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');

    const { result } = await run(true);

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).toHaveBeenCalledTimes(1);
    expect(result.rulesImport).toMatchObject({ proposed: 3, notSent: null });
  });

  it('neither asks about nor sends a file the binding sent before', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    seam.listRepoBindings.mockResolvedValue([{ ...BINDING, rulesImportedPaths: ['CLAUDE.md'] }]);

    const { out } = await run();

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(out).toContain('  rules       CLAUDE.md sent to review before');
  });

  it('asks about and sends only the file that was not sent before', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    await commit('AGENTS.md', '# Agents\n\n- Run the linter.\n');
    seam.listRepoBindings.mockResolvedValue([{ ...BINDING, rulesImportedPaths: ['CLAUDE.md'] }]);
    seam.importRepoRules.mockResolvedValue({
      files: [
        {
          path: 'AGENTS.md',
          status: 'imported',
          proposed: 1,
          alreadyKnown: 0,
          dismissedBefore: 0,
          failed: 0,
        },
      ],
    });

    const { out } = await run();

    expect(confirm).toHaveBeenCalledWith(['AGENTS.md']);
    const [, , , , files] = seam.importRepoRules.mock.calls[0]!;
    expect(files).toEqual([{ path: 'AGENTS.md', content: '# Agents\n\n- Run the linter.' }]);
    expect(out).toContain('  rules       1 rule from AGENTS.md waiting in review');
  });

  it('sends the next files when the binding sent the first ten before', async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `pkg${String(i).padStart(2, '0')}/AGENTS.md`);
    for (const path of paths) {
      await mkdir(join(cwd, dirname(path)), { recursive: true });
      await commit(path, `- Rule ${path}.\n`);
    }
    seam.listRepoBindings.mockResolvedValue([
      { ...BINDING, rulesImportedPaths: paths.slice(0, 10) },
    ]);

    await run();

    expect(confirm).toHaveBeenCalledWith(paths.slice(10));
    const [, , , , files] = seam.importRepoRules.mock.calls[0]!;
    expect((files as { path: string }[]).map((f) => f.path)).toEqual(paths.slice(10));
  });

  it('says how many rules past the server\'s ceiling a file had', async () => {
    await commit('AGENTS.md', '# Agents\n\n- Run the linter.\n');
    seam.importRepoRules.mockResolvedValue({
      files: [
        {
          path: 'AGENTS.md',
          status: 'imported',
          proposed: 41,
          alreadyKnown: 0,
          dismissedBefore: 0,
          failed: 0,
          rulesRead: 48,
          rulesNotRead: 69,
        },
      ],
    });

    const { out } = await run();

    expect(out).toMatch(
      /rules {7}41 rules from AGENTS\.md waiting in review: \S+\/review; 69 rules past the first 48 in AGENTS\.md were not read\n/
    );
  });

  it('says how many rules files the cap left for the next run', async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `pkg${String(i).padStart(2, '0')}/AGENTS.md`);
    for (const path of paths) {
      await mkdir(join(cwd, dirname(path)), { recursive: true });
      await commit(path, `- Rule ${path}.\n`);
    }

    const { result } = await run(true);

    const [, , , , files] = seam.importRepoRules.mock.calls[0]!;
    expect(files).toHaveLength(10);
    expect(result.rulesImport?.leftOver).toBe(2);
  });

  it('says a file was sent before instead of counting it again', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    seam.importRepoRules.mockResolvedValue({
      files: [{ path: 'CLAUDE.md', status: 'already_imported' }],
    });

    const { out } = await run();

    expect(out).toContain('  rules       CLAUDE.md sent to review before');
  });

  it('names the command that picks a Space when the repo has none', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    seam.importRepoRules.mockRejectedValue(
      new ApiError('shape', 'bound at workspace scope', 409, {
        success: false,
        code: 'NO_SPACE',
      })
    );

    const { result, out } = await run();

    expect(result.rulesImport?.refused).toBe('no_space');
    expect(out).toContain('  rules       CLAUDE.md not sent: this repo has no Space');
    expect(out).toContain('harbor bind --space <Space>');
  });

  it.runIf(CLOUD_EDITION)('says the files went when the wait runs out, not that they were not sent', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    seam.importRepoRules.mockRejectedValue(
      new ApiError('network', 'http://localhost:8100/v1/x did not answer within 120 s', null, {
        code: 'TIMEOUT',
      })
    );

    const { result, out } = await run();

    expect(result.rulesImport).toMatchObject({ stillReading: true, error: null });
    expect(out).toContain(
      '  rules       CLAUDE.md sent; still being read. Its rules will wait in review: http://localhost:5174/review'
    );
    expect(out).not.toContain('not sent');
  });

  it('finishes the install and prints the reason when the send fails', async () => {
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');
    seam.importRepoRules.mockRejectedValue(
      new ApiError('network', 'Could not reach http://localhost:8100/v1: ECONNREFUSED')
    );

    const { result, out } = await run();

    expect(result.installs).toHaveLength(1);
    expect(result.rulesImport?.error).toContain('ECONNREFUSED');
    expect(out).toContain('  rules       CLAUDE.md not sent: Could not reach');
  });
});

describe('the local edition', () => {
  /** Signs this machine in to the local app, as `harbor local` does. */
  const signInLocally = async (): Promise<void> => {
    await writeFile(
      join(home, '.harbor', 'auth.json'),
      JSON.stringify({
        runnerToken: 'runner-jwt',
        workspaceId: 'ws_acme',
        workspaceName: 'Acme',
        apiUrl: ENDPOINTS.apiUrl,
        signedInAt: '2026-09-30T10:00:00.000Z',
        edition: 'local',
      }),
      { mode: 0o600 }
    );
  };

  it('neither asks nor copies the repo rules into Harbor: the app reads the files in place', async () => {
    await signInLocally();
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');

    const { result, out } = await run();

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).not.toHaveBeenCalled();
    expect(result.rulesImport).toBeNull();
    expect(out).not.toContain('rules from CLAUDE.md');
  });

  it('still copies them on an explicit --import-rules, without asking', async () => {
    await signInLocally();
    await commit('CLAUDE.md', '# Rules\n\n- Use pnpm.\n');

    const { result } = await run(true);

    expect(confirm).not.toHaveBeenCalled();
    expect(seam.importRepoRules).toHaveBeenCalledTimes(1);
    expect(result.rulesImport).toMatchObject({ files: ['CLAUDE.md'] });
  });
});

describe('shouldSendRepoRules', () => {
  it.each([
    [false, undefined, false],
    [false, 'local', false],
    [true, 'local', true],
    [undefined, 'local', false],
    [true, undefined, true],
    [undefined, undefined, true],
  ] as const)('importRules %s on edition %s sends: %s', async (importRules, edition, expected) => {
    const { shouldSendRepoRules } = await import('../rules-send.js');
    expect(shouldSendRepoRules(importRules, edition)).toBe(expected);
  });
});

describe('the rules line', () => {
  const base = {
    files: ['CLAUDE.md', 'AGENTS.md'],
    notSent: null,
    stillReading: false,
    proposed: 0,
    added: 0,
    alreadyKnown: 0,
    alreadyImported: [] as string[],
    failed: 0,
    refused: null,
    error: null,
    reviewUrl: 'https://app.example.com/review',
    leftOver: 0,
    cutShort: { files: [] as string[], notRead: 0, read: 0 },
  } as const;

  it.each([
    [{ proposed: 1 }, '1 rule from CLAUDE.md and AGENTS.md waiting in review: https://app.example.com/review'],
    [
      { proposed: 4, failed: 1 },
      '4 rules from CLAUDE.md and AGENTS.md waiting in review: https://app.example.com/review; 1 part could not be read',
    ],
    [{ alreadyKnown: 5 }, 'CLAUDE.md and AGENTS.md: every rule is already in review or live'],
    [{}, 'CLAUDE.md and AGENTS.md: no rules found'],
    // A monorepo with 35 rules files heard nothing about the 25 left out.
    [
      { proposed: 2, leftOver: 25 },
      '2 rules from CLAUDE.md and AGENTS.md waiting in review: https://app.example.com/review; ' +
        '25 more rules files not sent yet: `harbor init --import-rules` sends the next 10',
    ],
    [
      { leftOver: 1 },
      'CLAUDE.md and AGENTS.md: no rules found; 1 more rules file not sent yet: ' +
        '`harbor init --import-rules` sends the next 10',
    ],
    // A big AGENTS.md: the server reads its first 48 rules and says how many
    // it left, instead of folding them into a section the model cannot answer.
    [
      { proposed: 40, cutShort: { files: ['AGENTS.md'], notRead: 69, read: 48 } },
      '40 rules from CLAUDE.md and AGENTS.md waiting in review: https://app.example.com/review; ' +
        '69 rules past the first 48 in AGENTS.md were not read',
    ],
    // Not sent at all: the files left out are not news yet.
    [
      { notSent: 'declined', leftOver: 25 },
      'CLAUDE.md and AGENTS.md not sent, as you chose. `harbor init --import-rules` sends it later',
    ],
    // The local edition: one person's own file goes live at once.
    [{ added: 12 }, '12 rules from CLAUDE.md and AGENTS.md added; your agents get them now'],
    [
      { added: 11, proposed: 1 },
      '11 rules from CLAUDE.md and AGENTS.md added; your agents get them now; ' +
        '1 more waiting in review: https://app.example.com/review',
    ],
  ] as const)('%j', async (patch, expected) => {
    const { rulesLine } = await import('../commands/init.js');
    expect(rulesLine({ ...base, ...patch })).toBe(expected);
  });

  it('names the command it was given', async () => {
    const { rulesLine } = await import('../rules-send.js');
    expect(rulesLine({ ...base, notSent: 'no_terminal' }, 'npx harborloop bind')).toBe(
      'CLAUDE.md and AGENTS.md not sent: no terminal to ask on. `npx harborloop bind --import-rules` sends it'
    );
  });
});

describe('the question', () => {
  /** Ask, type `typed` (or close stdin when null), and return the answer and what was printed. */
  const ask = async (typed: string | null, files: readonly string[] = ['CLAUDE.md']) => {
    const { askToSendRules } = await import('../commands/init.js');
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
    });
    const answer = askToSendRules(files, { input, output, terminal: false });
    if (typed === null) input.end();
    else input.write(`${typed}\n`);
    return { answer: await answer, printed };
  };

  it('names the files and what happens to them', async () => {
    const { printed } = await ask('', ['CLAUDE.md', 'packages/web/CLAUDE.md']);
    expect(printed).toContain('This repo commits CLAUDE.md and packages/web/CLAUDE.md.');
    expect(printed).toContain('Add their rules to Harbor, so your agents get them in every');
    expect(printed).toContain('You can edit or remove any of them later.');
    expect(printed).toContain('[y/N]');
  });

  it.each([
    ['', false],
    ['y', true],
    ['Yes', true],
    ['n', false],
    ['no', false],
  ] as const)('%j is %s', async (typed, expected) => {
    expect((await ask(typed)).answer).toBe(expected);
  });

  it.each(['later', 'ʋ', 'ט'])('asks again after %j, never reads it as an answer', async (stray) => {
    const { askToSendRules } = await import('../commands/init.js');
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
    });
    const answer = askToSendRules(['CLAUDE.md'], { input, output, terminal: false });
    input.write(`${stray}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    input.write('y\n');
    expect(await answer).toBe(true);
    expect(printed).toContain('Please type y or n (Enter is no).');
  });

  it('is a no when stdin closes without an answer', async () => {
    expect((await ask(null)).answer).toBe(false);
  });
});
