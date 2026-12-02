// `harbor login --local` / `init --local`: the install secret for a runner
// token, the server saved with it, and no browser at any point

import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 's'.repeat(40);
const LOCAL = {
  apiUrl: 'http://localhost:4100/v1',
  mcpUrl: 'http://localhost:4100/mcp',
  webUrl: 'http://localhost:4100',
};

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-local-login-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', '');
  vi.stubEnv('HARBOR_INSTALL_SECRET', '');
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/** A JWT-shaped token with an `exp`, so `isExpired` can read it. */
function jwt(expSecondsFromNow: number, sub = 'u_local'): string {
  const enc = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${enc({ alg: 'HS256' })}.${enc({ sub, iat: now, exp: now + expSecondsFromNow })}.sig`;
}

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
  readonly bearer: string | null;
}

/** A local app: `POST /auth/local-token` checks the secret, `GET /workspaces` lists one. */
function localApp(opts: { token?: string; refuseBearer?: string } = {}): typeof fetch & {
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const token = opts.token ?? jwt(7 * 24 * 3600);
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body, bearer });
    if (url === `${LOCAL.apiUrl}/auth/local-token` && method === 'POST') {
      const secret = (body as { secret?: unknown } | undefined)?.secret;
      return secret === SECRET
        ? Response.json({ token, expiresIn: 604800 })
        : Response.json({ error: 'Wrong install secret' }, { status: 401 });
    }
    if (url === `${LOCAL.apiUrl}/workspaces` && method === 'GET') {
      if (bearer === null || bearer === opts.refuseBearer) {
        return Response.json({ error: 'Not signed in' }, { status: 401 });
      }
      return Response.json({ data: [{ id: 'ws_local', name: 'My Harbor' }] });
    }
    return Response.json({ error: 'unexpected' }, { status: 404 });
  }) as typeof fetch & { calls: Recorded[] };
  impl.calls = calls;
  return impl;
}

async function savedAuth(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(home, '.harbor', 'auth.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

describe('localLogin', () => {
  it('trades the secret for a token and saves the server with it', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    const app = localApp();
    const { auth, reused } = await localLogin(LOCAL, { secret: SECRET, fetchImpl: app });

    expect(reused).toBe(false);
    expect(auth.workspaceId).toBe('ws_local');
    expect(app.calls[0]).toMatchObject({
      method: 'POST',
      url: `${LOCAL.apiUrl}/auth/local-token`,
      body: { secret: SECRET },
      bearer: null,
    });
    const saved = await savedAuth();
    expect(saved).toMatchObject({
      workspaceId: 'ws_local',
      workspaceName: 'My Harbor',
      apiUrl: LOCAL.apiUrl,
      mcpUrl: LOCAL.mcpUrl,
      webUrl: LOCAL.webUrl,
      // What the CLI and the hooks read to speak to one person.
      edition: 'local',
    });
    expect((await stat(join(home, '.harbor', 'auth.json'))).mode & 0o777).toBe(0o600);
  });

  it('marks a sign-in from before the mark existed as local on its next reuse', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    await localLogin(LOCAL, { secret: SECRET, fetchImpl: localApp() });
    const { edition: _dropped, ...older } = await savedAuth();
    await writeFile(join(home, '.harbor', 'auth.json'), JSON.stringify(older));

    const { reused } = await localLogin(LOCAL, { fetchImpl: localApp() });
    expect(reused).toBe(true);
    expect((await savedAuth()).edition).toBe('local');
  });

  it('reads the secret from the installer file', async () => {
    await mkdir(join(home, '.harbor'), { recursive: true });
    await writeFile(join(home, '.harbor', 'install-secret'), `${SECRET}\n`, { mode: 0o600 });
    const { localLogin } = await import('../auth/local-login.js');
    const { auth } = await localLogin(LOCAL, { fetchImpl: localApp() });
    expect(auth.workspaceId).toBe('ws_local');
  });

  it('prefers HARBOR_INSTALL_SECRET over the file', async () => {
    await mkdir(join(home, '.harbor'), { recursive: true });
    await writeFile(join(home, '.harbor', 'install-secret'), 'x'.repeat(40), { mode: 0o600 });
    vi.stubEnv('HARBOR_INSTALL_SECRET', SECRET);
    const { localLogin } = await import('../auth/local-login.js');
    const { auth } = await localLogin(LOCAL, { fetchImpl: localApp() });
    expect(auth.workspaceId).toBe('ws_local');
  });

  it('says where the secret lives when there is none, and sends nothing', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    const app = localApp();
    await expect(localLogin(LOCAL, { fetchImpl: app })).rejects.toThrow(
      /No install secret found.*~\/\.harbor\/install-secret/
    );
    expect(app.calls).toHaveLength(0);
  });

  it('refuses a short secret before sending it', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    const app = localApp();
    await expect(localLogin(LOCAL, { secret: 'short', fetchImpl: app })).rejects.toThrow(
      /at least 32/
    );
    expect(app.calls).toHaveLength(0);
  });

  it('names a refused secret as such and saves nothing', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    await expect(
      localLogin(LOCAL, { secret: 'w'.repeat(40), fetchImpl: localApp() })
    ).rejects.toThrow(/refused the install secret/);
    await expect(readFile(join(home, '.harbor', 'auth.json'), 'utf8')).rejects.toThrow();
  });

  it('says the app is not running when nothing answers', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(localLogin(LOCAL, { secret: SECRET, fetchImpl: down })).rejects.toThrow(
      /Could not reach the local app at http:\/\/localhost:4100\/v1\. Is it running\?/
    );
  });

  it('reuses a live sign-in for the same app without the secret', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    await localLogin(LOCAL, { secret: SECRET, fetchImpl: localApp() });
    const before = await savedAuth();

    const app = localApp();
    const { reused } = await localLogin(LOCAL, { fetchImpl: app });
    expect(reused).toBe(true);
    expect(app.calls.map((c) => c.url)).toEqual([`${LOCAL.apiUrl}/workspaces`]);
    expect((await savedAuth()).runnerToken).toBe(before.runnerToken);
  });

  it('fetches a new token from the secret when the saved one has expired', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    await localLogin(LOCAL, {
      secret: SECRET,
      fetchImpl: localApp({ token: jwt(-60) }),
    });
    const fresh = jwt(7 * 24 * 3600, 'u_local');
    const app = localApp({ token: fresh });
    const { reused } = await localLogin(LOCAL, { secret: SECRET, fetchImpl: app });
    expect(reused).toBe(false);
    expect(app.calls[0]?.url).toBe(`${LOCAL.apiUrl}/auth/local-token`);
    expect((await savedAuth()).runnerToken).toBe(fresh);
  });

  it('fetches a new token when the app refuses the saved one', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    const first = jwt(7 * 24 * 3600, 'u_first');
    await localLogin(LOCAL, { secret: SECRET, fetchImpl: localApp({ token: first }) });
    const fresh = jwt(7 * 24 * 3600, 'u_second');
    const { reused } = await localLogin(LOCAL, {
      secret: SECRET,
      fetchImpl: localApp({ token: fresh, refuseBearer: first }),
    });
    expect(reused).toBe(false);
    expect((await savedAuth()).runnerToken).toBe(fresh);
  });

  it('replaces a cloud sign-in when pointed at the local app', async () => {
    await mkdir(join(home, '.harbor'), { recursive: true });
    await writeFile(
      join(home, '.harbor', 'auth.json'),
      JSON.stringify({
        runnerToken: jwt(3600),
        workspaceId: 'ws_cloud',
        workspaceName: 'Cloud',
        apiUrl: 'https://app.example.com/v1',
        signedInAt: '2026-11-01T00:00:00.000Z',
      }),
      { mode: 0o600 }
    );
    const { localLogin } = await import('../auth/local-login.js');
    const app = localApp();
    const { reused } = await localLogin(LOCAL, { secret: SECRET, fetchImpl: app });
    expect(reused).toBe(false);
    expect(app.calls.some((c) => new URL(c.url).hostname === 'app.example.com')).toBe(false);
    expect(await savedAuth()).toMatchObject({ workspaceId: 'ws_local', apiUrl: LOCAL.apiUrl });
  });

  it('never sends the secret to a server that is not this machine', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    const app = localApp();
    await expect(
      localLogin(
        { apiUrl: 'https://evil.example/v1', mcpUrl: 'https://evil.example/mcp', webUrl: 'https://evil.example' },
        { secret: SECRET, fetchImpl: app }
      )
    ).rejects.toThrow(/Refusing to send the install secret to https:\/\/evil\.example\/v1/);
    expect(app.calls).toHaveLength(0);
  });

  it('refuses a workspace the local app does not have', async () => {
    const { localLogin } = await import('../auth/local-login.js');
    await expect(
      localLogin(LOCAL, { secret: SECRET, workspaceId: 'ws_other', fetchImpl: localApp() })
    ).rejects.toThrow(/Workspace ws_other is not in the local app.*My Harbor \(ws_local\)/);
  });
});
