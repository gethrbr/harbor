import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `_shared.mjs` captures `HARBOR_DIR` at IMPORT time and ESM hoists imports
// above statements, so the home has to exist before the import runs: the same
// `vi.hoisted` shape `toolcontext-gate.test.ts` uses, and for the same reason.
const HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-selfheal-'));
  process.env.HARBOR_HOME = dir;
  return dir;
});

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point of the test is to exercise the FILE the agent actually executes.
import { noteCheckout } from '../../hooks/_shared.mjs';
import { noteCheckout as cliNoteCheckout, parseRepoRegistry, readRepoRegistry } from '../repos.js';

const REGISTRY = join(HOME, 'repos.json');
const ORIGIN = 'https://github.com/acme/api';
const REPO = '/Users/dev/acme-api';

const read = (): string => readFileSync(REGISTRY, 'utf8');
const rows = (): readonly { originUrl: string; path: string }[] =>
  parseRepoRegistry(read()).map((r) => ({ originUrl: r.originUrl, path: r.path }));

beforeEach(() => {
  rmSync(REGISTRY, { force: true });
  rmSync(join(HOME, 'locks'), { recursive: true, force: true });
});

afterAll(() => {
  rmSync(HOME, { recursive: true, force: true });
});

describe('the recall hook registering the checkout it is standing in', () => {
  it('records a repo nothing on this machine had ever written down', () => {
    expect(noteCheckout(ORIGIN, REPO)).toBe(true);

    expect(rows()).toEqual([{ originUrl: ORIGIN, path: REPO }]);
  });

  it('writes nothing at all on every prompt after the first', () => {
    noteCheckout(ORIGIN, REPO);
    const stamped = read().replace(/"addedAt": "[^"]*"/, '"addedAt": "SENTINEL"');
    writeFileSync(REGISTRY, stamped, 'utf8');

    expect(noteCheckout(ORIGIN, REPO)).toBe(false);

    expect(read()).toBe(stamped);
  });

  it('re-files a checkout whose origin moved', () => {
    noteCheckout(ORIGIN, REPO);
    noteCheckout('https://github.com/acme-corp/api', REPO);

    expect(rows()).toEqual([{ originUrl: 'https://github.com/acme-corp/api', path: REPO }]);
  });

  it('does not re-file a checkout from one known repo to another', () => {
    const other = 'https://github.com/acme-corp/api';
    noteCheckout(ORIGIN, REPO, new Set([ORIGIN, other]));
    noteCheckout(other, REPO, new Set([ORIGIN, other]));
    expect(rows()).toEqual([{ originUrl: ORIGIN, path: REPO }]);
    noteCheckout(other, REPO, new Set([other]));
    expect(rows()).toEqual([{ originUrl: other, path: REPO }]);
  });

  it('keeps a second checkout of the same repository', () => {
    noteCheckout(ORIGIN, REPO);
    noteCheckout(ORIGIN, '/Users/dev/acme-api-wt');

    expect(rows()).toEqual([
      { originUrl: ORIGIN, path: REPO },
      { originUrl: ORIGIN, path: '/Users/dev/acme-api-wt' },
    ]);
  });

  it('normalises the origin to the key the binding is filed under', () => {
    noteCheckout('git@github.com:Acme/API.git', REPO);

    expect(rows()).toEqual([{ originUrl: ORIGIN, path: REPO }]);
  });

  it('rebuilds from a corrupt registry instead of throwing', () => {
    writeFileSync(REGISTRY, '{ not json at all', 'utf8');

    expect(() => noteCheckout(ORIGIN, REPO)).not.toThrow();
    expect(rows()).toEqual([{ originUrl: ORIGIN, path: REPO }]);
  });

  it('preserves rows it did not come to write', () => {
    writeFileSync(
      REGISTRY,
      JSON.stringify({
        version: 1,
        repos: [{ originUrl: 'https://github.com/acme/web', path: '/Users/dev/web', addedAt: 'x' }],
      }),
      'utf8'
    );

    noteCheckout(ORIGIN, REPO);

    expect(rows()).toEqual([
      { originUrl: 'https://github.com/acme/web', path: '/Users/dev/web' },
      { originUrl: ORIGIN, path: REPO },
    ]);
  });

  it.each([
    ['a blank origin', '', REPO],
    ['a repo with no origin at all', '   ', REPO],
    ['a missing path', ORIGIN, ''],
  ])('creates no registry for %s', (_label, origin, path) => {
    noteCheckout(origin, path);

    expect(() => read()).toThrow();
  });
});

describe('the registry, hook ⇄ CLI', () => {
  it('the daemon reads back exactly what the hook wrote', async () => {
    noteCheckout(ORIGIN, REPO);

    expect(await readRepoRegistry()).toEqual([
      { originUrl: ORIGIN, path: REPO, addedAt: expect.any(String) },
    ]);
  });

  it('the two writers produce byte-identical files for the same checkout', async () => {
    noteCheckout(ORIGIN, REPO);
    const fromHook = read();

    rmSync(REGISTRY, { force: true });
    await cliNoteCheckout(ORIGIN, REPO);

    // `addedAt` is the one field that cannot match: it is a clock reading, and
    // the point of the comparison is the SHAPE the other process has to parse.
    const strip = (raw: string): string => raw.replace(/"addedAt": "[^"]*"/g, '"addedAt": "T"');
    expect(strip(fromHook)).toBe(strip(read()));
  });

  it('neither writer loses the other’s rows', async () => {
    await cliNoteCheckout('https://github.com/acme/web', '/Users/dev/web');
    noteCheckout(ORIGIN, REPO);

    expect((await readRepoRegistry()).map((r) => r.path)).toEqual([
      '/Users/dev/web',
      REPO,
    ]);
  });
});

describe('the recall hook, as Claude Code actually runs it', () => {
  const HOOK = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));
  const E2E_ORIGIN = 'https://github.com/acme/repo';

  const STUB = `
    import { createServer } from 'node:http';
    createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ block: '' }));
      });
    }).listen(0, '127.0.0.1', function () {
      process.stdout.write('PORT ' + this.address().port + '\\n');
    });
  `;

  let e2eHome: string;
  let repo: string;
  let harborHome: string;
  let server: ChildProcess;

  const registry = (): string => join(harborHome, 'repos.json');

  const prompt = (sessionId: string, cwd = repo): void => {
    spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ session_id: sessionId, cwd, prompt: 'what does this do?' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: e2eHome, HARBOR_HOME: harborHome },
    });
  };

  beforeEach(async () => {
    e2eHome = await mkdtemp(join(tmpdir(), 'harbor-e2e-home-'));
    repo = realpathSync(await mkdtemp(join(tmpdir(), 'harbor-e2e-repo-')));
    harborHome = join(e2eHome, '.harbor');

    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', E2E_ORIGIN], { cwd: repo });

    server = spawn(process.execPath, ['--input-type=module', '-e', STUB], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const port = await new Promise<string>((done) => {
      server.stdout?.on('data', (chunk: Buffer) => {
        const match = /PORT (\d+)/.exec(chunk.toString());
        if (match) done(match[1]!);
      });
    });

    mkdirSync(join(e2eHome, '.claude'), { recursive: true });
    writeFileSync(
      join(e2eHome, '.claude', 'settings.json'),
      JSON.stringify({
        mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer t' } } },
      })
    );
    mkdirSync(harborHome, { recursive: true });
    writeFileSync(
      join(harborHome, 'synced-origins.json'),
      JSON.stringify({ apiBase: `http://127.0.0.1:${port}/v1`, origins: [E2E_ORIGIN] })
    );
  });

  afterEach(async () => {
    server.kill();
    await rm(e2eHome, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  it('registers the checkout on the first prompt of a bound repo', () => {
    prompt('s-1');

    expect(parseRepoRegistry(readFileSync(registry(), 'utf8'))).toEqual([
      { originUrl: E2E_ORIGIN, path: repo, addedAt: expect.any(String) },
    ]);
  });

  it('records the git root even when the session started in a subdirectory', () => {
    const nested = join(repo, 'packages', 'backend');
    mkdirSync(nested, { recursive: true });

    prompt('s-2', nested);

    expect(parseRepoRegistry(readFileSync(registry(), 'utf8'))[0]?.path).toBe(repo);
  });

  it('writes nothing for a repo that is not on this machine’s allowlist', () => {
    writeFileSync(
      join(harborHome, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [] })
    );

    prompt('s-3');

    expect(existsSync(registry())).toBe(false);
  });

  it('writes nothing while the repo is paused', () => {
    writeFileSync(
      join(harborHome, 'synced-origins.json'),
      JSON.stringify({
        apiBase: 'http://127.0.0.1:1/v1',
        origins: [E2E_ORIGIN],
        pause: { global: null, repos: { [E2E_ORIGIN]: 'off' } },
      })
    );

    prompt('s-4');

    expect(existsSync(registry())).toBe(false);
  });
});
