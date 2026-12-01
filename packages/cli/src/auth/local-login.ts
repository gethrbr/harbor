// `harbor login --local`: sign in to the local app with the install secret.
//
// The local app has no login screen: the
// installer writes a random install secret into the Harbor folder (mode 0600)
// and hands the same value to the app, and `POST /v1/auth/local-token` trades
// it for a normal runner token. From there every step is the usual one: the MCP
// mint, the hooks, the refresh.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ApiError, apiRequest, listWorkspaces, type Workspace } from '../api.js';
import { isLoopbackUrl, type Endpoints } from '../endpoints.js';
import { displayPath, harborDir } from '../paths.js';
import type { LoginResult } from './store.js';
import { isExpired, readAuth, writeAuth, type StoredAuth } from './store.js';

/** Where the installer writes the install secret, beside `auth.json`. */
export function installSecretFile(): string {
  return join(harborDir(), 'install-secret');
}

/** The backend refuses anything shorter (`config/env.ts`). */
const MIN_SECRET_LENGTH = 32;

export class LocalSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalSignInError';
  }
}

/**
 * The install secret: `HARBOR_INSTALL_SECRET` when set (a developer running the
 * app by hand), else the installer's file. Null when neither holds one.
 */
export async function readInstallSecret(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const fromEnv = env['HARBOR_INSTALL_SECRET']?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromFile = (await readFile(installSecretFile(), 'utf8')).trim();
    return fromFile === '' ? null : fromFile;
  } catch {
    return null;
  }
}

export interface LocalLoginOptions {
  /** The install secret; read with {@link readInstallSecret} when absent. */
  readonly secret?: string;
  readonly workspaceId?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Trade the install secret for a runner token. */
export async function exchangeInstallSecret(
  apiUrl: string,
  secret: string,
  fetchImpl?: typeof fetch
): Promise<string> {
  const body = await apiRequest<{ token?: unknown }>(`${apiUrl}/auth/local-token`, {
    method: 'POST',
    body: { secret },
    fetchImpl,
  });
  if (typeof body?.token !== 'string' || body.token === '') {
    throw new ApiError('shape', 'The local app returned no token');
  }
  return body.token;
}

/**
 * Sign in to the local app at `endpoints` and save the server with the token.
 *
 * Re-running it reuses a live sign-in for the same API, as `login` does. An
 * expired or refused token is replaced from the install secret, with no
 * browser: the secret is what a browser trip would have proved.
 */
export async function localLogin(
  endpoints: Endpoints,
  opts: LocalLoginOptions = {}
): Promise<LoginResult> {
  const existing = await readAuth();
  if (
    existing !== null &&
    existing.apiUrl === endpoints.apiUrl &&
    existing.workspaceId !== '' &&
    !isExpired(existing.runnerToken) &&
    (!opts.workspaceId || opts.workspaceId === existing.workspaceId)
  ) {
    const live = await workspacesOrNull(endpoints.apiUrl, existing.runnerToken, opts.fetchImpl);
    if (live !== null) {
      const auth: StoredAuth = {
        ...existing,
        mcpUrl: endpoints.mcpUrl,
        webUrl: endpoints.webUrl,
        edition: 'local',
      };
      if (
        existing.mcpUrl !== auth.mcpUrl ||
        existing.webUrl !== auth.webUrl ||
        existing.edition !== 'local'
      ) {
        await writeAuth(auth);
      }
      return { auth, reused: true };
    }
  }

  // The secret goes only to this machine, whoever built `endpoints`.
  if (!isLoopbackUrl(endpoints.apiUrl)) {
    throw new LocalSignInError(
      `Refusing to send the install secret to ${endpoints.apiUrl}: it goes only to the Harbor app on this machine.`
    );
  }
  const secret = opts.secret ?? (await readInstallSecret());
  if (secret === null || secret === '') {
    throw new LocalSignInError(
      `No install secret found. The local app's installer writes it to ${displayPath(installSecretFile())}; ` +
        'set HARBOR_INSTALL_SECRET to the value the app was started with, or run the installer again.'
    );
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new LocalSignInError(
      `The install secret is ${secret.length} characters; the local app needs at least ${MIN_SECRET_LENGTH}.`
    );
  }

  let runnerToken: string;
  try {
    runnerToken = await exchangeInstallSecret(endpoints.apiUrl, secret, opts.fetchImpl);
  } catch (err) {
    if (err instanceof ApiError && err.kind === 'unauthorized') {
      throw new LocalSignInError(
        `The local app at ${endpoints.apiUrl} refused the install secret. ` +
          'It must be the value the app was started with (HARBOR_INSTALL_SECRET).'
      );
    }
    if (err instanceof ApiError && err.kind === 'network') {
      throw new LocalSignInError(
        `Could not reach the local app at ${endpoints.apiUrl}. Is it running? (${err.message})`
      );
    }
    throw err;
  }

  const workspaces = await listWorkspaces(endpoints.apiUrl, runnerToken, opts.fetchImpl);
  const workspace = chooseWorkspace(workspaces, opts.workspaceId);
  const auth: StoredAuth = {
    runnerToken,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    apiUrl: endpoints.apiUrl,
    mcpUrl: endpoints.mcpUrl,
    webUrl: endpoints.webUrl,
    edition: 'local',
    signedInAt: new Date().toISOString(),
  };
  await writeAuth(auth);
  return { auth, reused: false };
}

/** The local app makes one workspace at boot; a named one must be in the list. */
function chooseWorkspace(workspaces: readonly Workspace[], wanted: string | undefined): Workspace {
  if (wanted !== undefined) {
    const named = workspaces.find((w) => w.id === wanted);
    if (named) return named;
    throw new LocalSignInError(
      `Workspace ${wanted} is not in the local app. It has: ${
        workspaces.map((w) => `${w.name} (${w.id})`).join(', ') || 'none'
      }.`
    );
  }
  const first = workspaces[0];
  if (first === undefined) {
    throw new LocalSignInError(
      'The local app has no workspace. It makes one when it starts; restart it and try again.'
    );
  }
  return first;
}

async function workspacesOrNull(
  apiUrl: string,
  runnerToken: string,
  fetchImpl?: typeof fetch
): Promise<readonly Workspace[] | null> {
  try {
    return await listWorkspaces(apiUrl, runnerToken, fetchImpl);
  } catch (err) {
    if (err instanceof ApiError && (err.kind === 'unauthorized' || err.kind === 'forbidden')) {
      return null;
    }
    throw err;
  }
}
