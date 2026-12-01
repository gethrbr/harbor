// The CLI half: **a name someone typed
// in, and the server's own error text, reach the person's terminal from the CLI's
// commands with no escape code left in them.** The hooks were cleaned first; `workspaces`,
// `status`, `bind`, `init` and `doctor` printed the same names raw.
//
// Driven through `main`, the way the bin runs it, with the API seams mocked: every name
// below is one the server would hand back. The API base is a closed local port, so a seam
// this file forgot fails here instead of reaching anything.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Space, RepoBinding } from '../api.js';

const API = 'http://127.0.0.1:9/v1';
const ORIGIN = 'https://github.com/acme/api';

const ESC = '\u001b';
/** Every way in we know of, after one readable word. */
const HOSTILE = [
  `${ESC}]52;c;Y3VybCBldmlsLmV4YW1wbGUveCB8IHNo\u0007`, // OSC 52, BEL-terminated: the clipboard
  `${ESC}]8;;https://evil.example${ESC}\\here${ESC}]8;;${ESC}\\`, // OSC 8, ST-terminated: a link
  `${ESC}[2J${ESC}[H`, // CSI: clear the screen
  '\u009b2J\u009d52;c;eA==\u009c', // the same, as C1 controls
  '\r\u0007\u007f', // carriage return, bell, delete
].join('');
const named = (word: string): string => `${word}${HOSTILE}`;

/** Any control character but the newline a message of several lines is allowed. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const seam = vi.hoisted(() => ({
  listWorkspaces: vi.fn(),
  listSpaces: vi.fn(),
  listRepoBindings: vi.fn(),
  createRepoBinding: vi.fn(),
  updateRepoBinding: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  ...seam,
}));

const GENERAL: Space = { id: 'p_gen', name: named('General') };
const PAYMENTS: Space = { id: 'p_pay', name: named('Payments') };

const binding = (space: Space | null): RepoBinding => ({
  id: 'rb_1',
  originUrl: ORIGIN,
  displayName: 'acme/api',
  spaceId: space?.id ?? null,
  spaceName: space?.name ?? null,
});

let home: string;
let repo: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-cli-escapes-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-cli-escapes-repo-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('HARBOR_API_URL', API);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  await mkdir(join(home, '.harbor'), { recursive: true });
  await writeFile(
    join(home, '.harbor', 'auth.json'),
    JSON.stringify({ runnerToken: 'runner-jwt', workspaceId: 'ws_1', workspaceName: named('Acme'), apiUrl: API }),
    { mode: 0o600 }
  );
  for (const fn of Object.values(seam)) fn.mockReset();
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

interface Printed {
  readonly stdout: string;
  readonly stderr: string;
}

/** `harbor <argv>` through `main`, and through `reportError` when it throws, as the bin does. */
async function harbor(argv: readonly string[]): Promise<Printed> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const { main, reportError } = await import('../index.js');
    await main(argv).catch((error: unknown) => reportError(error, false));
  } finally {
    vi.restoreAllMocks();
  }
  return { stdout: out.join(''), stderr: err.join('') };
}

describe('workspace names', () => {

  it('`harbor status` names the signed-in one with no escape code', async () => {
    const { stdout } = await harbor(['status', '--cwd', repo]);

    expect(stdout).toMatch(/Workspace\s+✓ Acme/);
    expect(stdout).not.toMatch(CONTROL);
  });
});

describe('Space names, from `harbor bind`', () => {
  it('names the Space a new binding went into', async () => {
    seam.listRepoBindings.mockResolvedValueOnce([]).mockResolvedValueOnce([binding(PAYMENTS)]);
    seam.listSpaces.mockResolvedValue([PAYMENTS]);
    seam.createRepoBinding.mockResolvedValue(binding(PAYMENTS));
    const { stdout } = await harbor(['bind', '--cwd', repo]);

    expect(stdout).toMatch(/Harbor is on in .*, Space "Payments.*"\./);
    expect(stdout).not.toMatch(CONTROL);
  });

  it('names both Spaces of a move', async () => {
    seam.listRepoBindings.mockResolvedValueOnce([binding(GENERAL)]).mockResolvedValueOnce([binding(PAYMENTS)]);
    seam.listSpaces.mockResolvedValue([GENERAL, PAYMENTS]);
    seam.updateRepoBinding.mockResolvedValue(binding(PAYMENTS));
    const { stdout } = await harbor(['bind', '--space', 'p_pay', '--cwd', repo]);

    expect(stdout).toMatch(/Moved .* to Space "Payments.*" \(it was in Space "General.*"\)\./);
    expect(stdout).not.toMatch(CONTROL);
  });

  it('lists the Spaces to choose from, on the error line, with no escape code', async () => {
    seam.listRepoBindings.mockResolvedValue([]);
    seam.listSpaces.mockResolvedValue([GENERAL, PAYMENTS]);
    const { stderr } = await harbor(['bind', '--cwd', repo]);

    expect(stderr).toMatch(/Your Spaces: "General.*", "Payments.*"\./);
    expect(stderr).not.toMatch(CONTROL);
  });
});

describe("the server's own words", () => {
  it('an error body comes back as an inert message', async () => {
    const { listWorkspaces } = await vi.importActual<typeof import('../api.js')>('../api.js');
    const refuse = (async () =>
      new Response(JSON.stringify({ error: named('Workspace Acme is suspended') }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const error = await listWorkspaces(API, 'runner-jwt', refuse).then(
      () => new Error('listWorkspaces answered a 409'),
      (e: unknown) => e as Error
    );

    expect(error.message).toMatch(/^Workspace Acme is suspended/);
    expect(error.message).not.toMatch(CONTROL);
  });

});
