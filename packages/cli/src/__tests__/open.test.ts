// `harbor open`: the web app in the browser, signed in.
// Against the local app it trades this machine's saved sign-in for a one-time
// link and never sends the install secret.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LOCAL = {
  apiUrl: 'http://localhost:4100/v1',
  mcpUrl: 'http://localhost:4100/mcp',
  webUrl: 'http://localhost:4100',
};
const CLOUD = {
  apiUrl: 'https://app.example.com/v1',
  mcpUrl: 'https://mcp.example.com/mcp',
  webUrl: 'https://app.example.com',
};
const LINK = 'http://localhost:4100/v1/auth/local-session?code=one-time';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-open-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', '');
  vi.stubEnv('HARBOR_INSTALL_SECRET', 's'.repeat(40));
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function jwt(expSecondsFromNow: number): string {
  const enc = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${enc({ alg: 'HS256' })}.${enc({ sub: 'u_local', iat: now, exp: now + expSecondsFromNow })}.sig`;
}

async function saveSignIn(apiUrl: string, runnerToken: string): Promise<void> {
  const { writeAuth } = await import('../auth/store.js');
  await writeAuth({
    runnerToken,
    workspaceId: 'w1',
    workspaceName: 'My Harbor',
    apiUrl,
    signedInAt: new Date().toISOString(),
  });
}

interface Call {
  readonly url: string;
  readonly method: string;
  readonly bearer: string | null;
  readonly body: string | undefined;
}

function app(answer: () => Response): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      bearer: headers.get('authorization')?.replace(/^Bearer /, '') ?? null,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return answer();
  }) as typeof fetch & { calls: Call[] };
  impl.calls = calls;
  return impl;
}

describe('harbor open, local app', () => {
  it('asks for a one-time link with the saved sign-in and opens it', async () => {
    const token = jwt(3600);
    await saveSignIn(LOCAL.apiUrl, token);
    const { runOpen, savedLocalToken } = await import('../commands/open.js');
    const fetchImpl = app(() => Response.json({ url: LINK, expiresInMs: 60_000 }));
    const opened: string[] = [];

    const result = await runOpen({
      endpoints: LOCAL,
      localToken: () => savedLocalToken(LOCAL),
      openBrowser: (url) => opened.push(url),
      fetchImpl,
    });

    expect(fetchImpl.calls).toEqual([
      { url: `${LOCAL.apiUrl}/auth/local-browser-link`, method: 'POST', bearer: token, body: '{}' },
    ]);
    expect(opened).toEqual([LINK]);
    expect(result).toEqual({ url: LINK, local: true, opened: true });
  });

  it('never sends the install secret, even with one on the machine', async () => {
    await saveSignIn(LOCAL.apiUrl, jwt(3600));
    const { runOpen, savedLocalToken } = await import('../commands/open.js');
    const fetchImpl = app(() => Response.json({ url: LINK }));
    await runOpen({
      endpoints: LOCAL,
      localToken: () => savedLocalToken(LOCAL),
      openBrowser: () => undefined,
      fetchImpl,
    });
    expect(fetchImpl.calls.some((call) => call.url.endsWith('/auth/local-token'))).toBe(false);
    expect(fetchImpl.calls.some((call) => call.body?.includes('s'.repeat(40)))).toBe(false);
  });

  // A new user who runs `harbor app` (or `harbor ui`) before `harbor local`:
  // logging in cannot help, there is nothing set up to log in to.
  it('with no sign-in at all, says to set Harbor up with harbor local', async () => {
    const { OpenError, savedLocalToken } = await import('../commands/open.js');
    await expect(savedLocalToken(LOCAL)).rejects.toThrow(OpenError);
    await expect(savedLocalToken(LOCAL)).rejects.toThrow(/not set up on this machine yet\. Run `harbor local`/);
    await expect(savedLocalToken(LOCAL)).rejects.not.toThrow(/harbor login/);
  });

  it.each([
    ['an expired sign-in', async () => saveSignIn(LOCAL.apiUrl, jwt(-60))],
    ['a sign-in to another server', async () => saveSignIn(CLOUD.apiUrl, jwt(3600))],
  ])('says to sign in first with %s', async (_label, setUp) => {
    await setUp();
    const { OpenError, savedLocalToken } = await import('../commands/open.js');
    await expect(savedLocalToken(LOCAL)).rejects.toThrow(OpenError);
    await expect(savedLocalToken(LOCAL)).rejects.toThrow(/harbor login --local/);
  });

  it('with --no-browser hands back the link and opens nothing', async () => {
    const { runOpen, renderOpen } = await import('../commands/open.js');
    const opened: string[] = [];
    const result = await runOpen({
      endpoints: LOCAL,
      localToken: async () => 'token',
      openBrowser: (url) => opened.push(url),
      noBrowser: true,
      fetchImpl: app(() => Response.json({ url: LINK })),
    });
    expect(opened).toEqual([]);
    expect(result.opened).toBe(false);
    expect(renderOpen(result)).toContain(LINK);
  });

  it('does not print the link when it opened it', async () => {
    const { renderOpen } = await import('../commands/open.js');
    expect(renderOpen({ url: LINK, local: true, opened: true })).not.toContain('one-time');
  });

  it.each([
    ['a link off this machine', { url: 'https://attacker.example/v1/auth/local-session?code=x' }],
    ['no link', {}],
  ])('refuses to open %s', async (_label, body) => {
    const { OpenError, runOpen } = await import('../commands/open.js');
    const opened: string[] = [];
    await expect(
      runOpen({
        endpoints: LOCAL,
        localToken: async () => 'token',
        openBrowser: (url) => opened.push(url),
        fetchImpl: app(() => Response.json(body)),
      })
    ).rejects.toThrow(OpenError);
    expect(opened).toEqual([]);
  });

  it('says the app is not running when nothing answers', async () => {
    const { runOpen } = await import('../commands/open.js');
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(
      runOpen({ endpoints: LOCAL, localToken: async () => 'token', openBrowser: () => undefined, fetchImpl })
    ).rejects.toThrow(/Is it running\?/);
  });

  it('starts a stopped app on this machine, then opens the page', async () => {
    const { runOpen } = await import('../commands/open.js');
    let up = false;
    const fetchImpl = (async () => {
      if (!up) throw new TypeError('fetch failed');
      return Response.json({ url: LINK });
    }) as unknown as typeof fetch;
    const opened: string[] = [];
    const result = await runOpen({
      endpoints: LOCAL,
      localToken: async () => 'token',
      openBrowser: (url) => opened.push(url),
      fetchImpl,
      startLocalApp: async () => {
        up = true;
      },
    });
    expect(up).toBe(true);
    expect(opened).toEqual([LINK]);
    expect(result.local).toBe(true);
  });

  it('says so when the app it started still does not answer', async () => {
    const { runOpen } = await import('../commands/open.js');
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(
      runOpen({
        endpoints: LOCAL,
        localToken: async () => 'token',
        openBrowser: () => undefined,
        fetchImpl,
        startLocalApp: async () => undefined,
      })
    ).rejects.toThrow(/still does not answer/);
  });
});

