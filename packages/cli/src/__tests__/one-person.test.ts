// The CLI and its hooks speak to one person on a machine signed in to the Harbor
// app on this machine, and say what they always said
// everywhere else. Each case has its cloud control beside it.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// `_shared.mjs` reads `HARBOR_DIR` at import time, so the home exists first.
const HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-one-person-'));
  process.env.HARBOR_HOME = dir;
  return dir;
});

// @ts-expect-error: a plain `.mjs` with no types, the file the hooks run.
import { resetOnePersonForTests, said } from '../../hooks/_shared.mjs';
// @ts-expect-error: a plain `.mjs` with no types, the file the hooks run.
import { renderUsedRules } from '../../hooks/_receipt.mjs';
import { localAiKeyCheck, localAppCheck, LOCAL_APP_START_FIX } from '../commands/doctor.js';
import { outsideReposSpace } from '../outside-repos.js';

const LOCAL = {
  apiUrl: 'http://localhost:4100/v1',
  mcpUrl: 'http://localhost:4100/mcp',
  webUrl: 'http://localhost:4100',
};

function signIn(edition: 'local' | 'cloud'): void {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(
    join(HOME, 'auth.json'),
    JSON.stringify({
      runnerToken: 'x.y.z',
      workspaceId: 'ws_1',
      workspaceName: 'My Harbor',
      apiUrl: edition === 'local' ? LOCAL.apiUrl : 'https://app.example.com/v1',
      ...(edition === 'local' ? { edition: 'local' } : {}),
      signedInAt: new Date().toISOString(),
    })
  );
  resetOnePersonForTests();
}

afterEach(() => {
  rmSync(join(HOME, 'auth.json'), { force: true });
  resetOnePersonForTests();
});

afterAll(() => {
  rmSync(HOME, { recursive: true, force: true });
});

describe('the hooks', () => {
  it("say the rules an answer used are the person's", () => {
    const rows = [{ n: 1, title: 'The local app runs on port 4100', detail: 'rule' }];
    signIn('local');
    expect(renderUsedRules(rows)).toContain('your agent used 1 rule');
  });


  it('say their own words when signed in to the local app', () => {
    signIn('local');
    expect(said('New context surfaced for this turn:')).toBe('New context surfaced for this turn:');
  });


  it("never reword a sentence that is not one of Harbor's own", () => {
    signIn('cloud');
    const rule = 'Ask before tagging; the release owner decides.';
    expect(said(rule)).toBe(rule);
  });
});

describe('the help', () => {
  const help = async (argv: readonly string[] = ['help']): Promise<string> => {
    const { main } = await import('../index.js');
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await main(argv);
    } finally {
      spy.mockRestore();
    }
    return written.join('');
  };

  it('offers one person only what works on this machine', async () => {
    signIn('local');
    const text = await help();
    expect(text).toContain("harbor: your coding agents' memory, on this machine");
    expect(text).not.toMatch(/--headless|--plugin|harbor workspaces/);
  });

});

describe('harbor doctor on the local app', () => {
  it('says the app is answering', async () => {
    const check = await localAppCheck(LOCAL, (async () => new Response('{}', { status: 200 })) as typeof fetch);
    expect(check).toMatchObject({ label: 'Local app', state: 'ok', detail: 'answering at http://localhost:4100' });
  });

  it('says how to start it when nothing answers', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const check = await localAppCheck(LOCAL, down);
    expect(check).toMatchObject({ label: 'Local app', state: 'fail', fix: LOCAL_APP_START_FIX });
    expect(LOCAL_APP_START_FIX).toContain('harbor local');
  });

  // No AI key is the design, so it is said, never a fault.
  const health = (body: unknown): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;

  it.each([
    ['none', 'none; your agent does the checks'],
    ['some', 'set for some checks; your agent does the rest'],
    ['all', 'set; Harbor runs its own checks'],
  ])('names who does the checks when the key is %s', async (aiKey, detail) => {
    const check = await localAiKeyCheck(LOCAL, health({ status: 'healthy', aiKey }));
    expect(check).toEqual({ label: 'AI key', state: 'ok', detail });
  });

  it('says nothing when an older app does not report it', async () => {
    expect(await localAiKeyCheck(LOCAL, health({ status: 'healthy' }))).toBeNull();
  });
});

describe('the Space for work outside a repo', () => {
  it('is the one you chose, on the local app', () => {
    signIn('local');
    expect(outsideReposSpace(undefined)).toBe('the Space you chose for work outside a repo');
  });

});

describe('a machine that reads as signed out', () => {
  it('says the sign-in file is damaged when it is there but broken', async () => {
    const { NotSignedInError } = await import('../commands/bind.js');
    expect(new NotSignedInError().message).toMatch(/^Harbor is not set up on this machine yet\. Run harbor local/);
    writeFileSync(join(HOME, 'auth.json'), '{"runnerToken": "x.y');
    expect(new NotSignedInError().message).toMatch(/sign-in file \(.*auth\.json\) is damaged, so this machine reads as signed out\. Run harbor local/);
  });
});

describe('a local app that is not running', () => {
  const refused = (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch;

  it('says to start it with harbor local', async () => {
    signIn('local');
    const { apiRequest } = await import('../api.js');
    await expect(apiRequest('http://localhost:4100/v1/workspaces/ws_1/spaces', { fetchImpl: refused })).rejects.toMatchObject({
      message: 'The Harbor app on this machine is not answering at http://localhost:4100. Start it with harbor local, then try again. (ECONNREFUSED)',
    });
  });

  it('keeps the plain line for a cloud sign-in', async () => {
    signIn('cloud');
    const { apiRequest } = await import('../api.js');
    await expect(apiRequest('http://localhost:4100/v1/x', { fetchImpl: refused })).rejects.toMatchObject({
      message: 'Could not reach http://localhost:4100/v1/x: ECONNREFUSED',
    });
  });
});
