// `harbor open` (or `harbor ui`): the web app, in the browser, signed in.
//
// The local app serves no page until this asks: minting the link turns its
// page on. A stopped local app is started first.
//
// The local app has no login screen. The CLI holds
// this machine's credential, so it asks the local app for a one-time link
// (`POST /v1/auth/local-browser-link`, which works once and for a minute) and
// opens it; the link sets the browser's session cookie.

import { apiRequest, ApiError } from '../api.js';
import { isLoopbackUrl, type Endpoints } from '../endpoints.js';

export interface OpenResult {
  /** Where the browser was sent. A local one-time link is never printed. */
  readonly url: string;
  readonly local: boolean;
  readonly opened: boolean;
}

export interface OpenDeps {
  readonly endpoints: Endpoints;
  /** A live runner token for the local app ({@link savedLocalToken}). */
  readonly localToken: () => Promise<string>;
  readonly openBrowser: (url: string) => void;
  /** `--no-browser`: hand back the link instead of opening it. */
  readonly noBrowser?: boolean;
  readonly fetchImpl?: typeof fetch;
  /** Start the app on this machine when it does not answer (`runLocalUp`). */
  readonly startLocalApp?: () => Promise<void>;
}

export class OpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenError';
  }
}

/**
 * The saved sign-in for the local app at `endpoints`, never a fresh one: a
 * fresh one sends the install secret, which only `init --local` and
 * `login --local` do (the hooks treat those as the person's verbs).
 */
export async function savedLocalToken(endpoints: Endpoints): Promise<string> {
  const { isExpired, readAuth } = await import('../auth/store.js');
  const auth = await readAuth();
  // Never set up: `harbor login --local` cannot help, there is no app yet. A new
  // user who ran `harbor app` before `harbor local` was told to log in
  // (2026-12-09 install test).
  if (auth === null) {
    throw new OpenError('Harbor is not set up on this machine yet. Run `harbor local` in a terminal to set it up.');
  }
  if (auth.apiUrl !== endpoints.apiUrl || isExpired(auth.runnerToken)) {
    throw new OpenError(
      `This machine is not signed in to the local app at ${endpoints.apiUrl}. Run \`harbor login --local\` first.`
    );
  }
  return auth.runnerToken;
}

export async function runOpen(deps: OpenDeps): Promise<OpenResult> {
  const { endpoints } = deps;

  const token = await deps.localToken();
  const askForLink = (): Promise<{ url?: unknown }> =>
    apiRequest<{ url?: unknown }>(`${endpoints.apiUrl}/auth/local-browser-link`, {
      method: 'POST',
      body: {},
      bearer: token,
      fetchImpl: deps.fetchImpl,
    });
  const unreachable = (err: unknown): boolean => err instanceof ApiError && err.kind === 'network';
  let body: { url?: unknown };
  try {
    body = await askForLink();
  } catch (err) {
    if (!unreachable(err)) throw err;
    if (!deps.startLocalApp) {
      throw new OpenError(`Could not reach the local app at ${endpoints.apiUrl}. Is it running? (${(err as Error).message})`);
    }
    await deps.startLocalApp();
    try {
      body = await askForLink();
    } catch (again) {
      if (unreachable(again)) {
        throw new OpenError(`Harbor started, but ${endpoints.apiUrl} still does not answer. Run \`harbor doctor\` to see why.`);
      }
      throw again;
    }
  }
  if (typeof body?.url !== 'string' || !isLoopbackUrl(body.url)) {
    // The link carries a session; never open one that leaves this machine.
    throw new OpenError(`The local app at ${endpoints.apiUrl} did not return a sign-in link on this machine.`);
  }
  if (!deps.noBrowser) deps.openBrowser(body.url);
  return { url: body.url, local: true, opened: !deps.noBrowser };
}

export function renderOpen(result: OpenResult): string {
  if (result.opened) {
    return result.local
      ? 'Opened Harbor in your browser, signed in. The link worked once.'
      : `Opened ${result.url} in your browser.`;
  }
  return result.local
    ? `Open this link within a minute. It works once and signs that browser in:\n  ${result.url}`
    : `Open ${result.url} in your browser.`;
}
