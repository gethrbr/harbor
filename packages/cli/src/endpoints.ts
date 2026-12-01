// Where this CLI points, and the one place to change it.
//
// The defaults come from `default-endpoints.ts`, so a bare `npx harborloop init`
// needs nothing exported. The API base takes `/v1` and the MCP URL takes `/mcp`,
// while the backend's own `API_URL` / `MCP_BASE_URL` settings are bare origins.
//
// Overrides for another server:
//     export HARBOR_API_URL=http://localhost:4100/v1
//     export HARBOR_MCP_URL=http://localhost:4100/mcp
//     export HARBOR_WEB_URL=http://localhost:4100

/**
 * The `HARBOR_*` overrides are a developer and CI seam, so `--help` does not
 * advertise them.
 *
 * They are safe in a shipped binary: a stored credential is always sent to the
 * `apiUrl` it was minted against, never to an env-supplied one (`daily.ts`). An
 * attacker-set `HARBOR_API_URL` cannot redirect an existing token.
 */
import { defaultEndpoints } from './default-endpoints.js';
import { CLOUD_SERVER_HINT } from './edition-words.js';

export const PROD_MCP_URL = defaultEndpoints.mcpUrl;

export interface Endpoints {
  /** Backend base, ends in `/v1`, no trailing slash. */
  readonly apiUrl: string;
  /** MCP server URL written into the agent's config. */
  readonly mcpUrl: string;
  /** The web app's origin. */
  readonly webUrl: string;
}

const strip = (url: string): string => url.replace(/\/+$/, '');

/**
 * Resolve endpoints from the environment, falling back to production.
 *
 * Every value stays overridable, since a CLI may point at a self-hosted backend
 * or localhost.
 */
export function resolveEndpoints(env: NodeJS.ProcessEnv = process.env): Endpoints {
  // An empty value is treated as unset, which is why this is `||` on the
  // trimmed string rather than `??` on the variable.
  const read = (suffix: string): string | undefined => env[`HARBOR_${suffix}`]?.trim() || undefined;
  return {
    apiUrl: strip(read('API_URL') || defaultEndpoints.apiUrl),
    mcpUrl: strip(read('MCP_URL') || defaultEndpoints.mcpUrl),
    webUrl: strip(read('WEB_URL') || defaultEndpoints.webUrl),
  };
}

/** The server a sign-in saved in `auth.json`, as far as it was saved. */
export interface SavedServer {
  readonly apiUrl: string;
  readonly mcpUrl?: string;
  readonly webUrl?: string;
}

/**
 * Where this run points: each value from the environment when set, else from
 * the saved sign-in, else production.
 *
 * The saved sign-in lets a machine signed in to a local app keep using it with
 * nothing exported.
 * A file holding only `apiUrl` takes its other two values from the defaults.
 *
 * The saved values are read only from the person's own sign-in, never from a
 * repo, so they carry the same trust as the token next to them.
 */
export function resolveEndpointsWithSaved(
  saved: SavedServer | null,
  env: NodeJS.ProcessEnv = process.env
): Endpoints {
  const fromEnv = resolveEndpoints(env);
  if (saved === null) return fromEnv;
  const prod = resolveEndpoints({});
  // A saved value counts only when it is production or this machine. A moved
  // `HARBOR_HOME` lets a repo ship `auth.json`, and a server it names would
  // otherwise get this run's requests and its login page; the hooks gate
  // the same file the same way.
  const pick = (which: keyof Endpoints, savedValue: string | undefined): string => {
    const value = savedValue?.trim();
    if (fromEnv[which] !== prod[which] || !value) return fromEnv[which];
    const url = strip(value);
    return url === prod[which] || isLoopbackUrl(url) ? url : fromEnv[which];
  };
  return {
    apiUrl: pick('apiUrl', saved.apiUrl),
    mcpUrl: pick('mcpUrl', saved.mcpUrl),
    webUrl: pick('webUrl', saved.webUrl),
  };
}

/**
 * The three URLs of a local app at `server` (an origin such as
 * `http://localhost:4100`): the API under `/v1`, the MCP server under `/mcp`,
 * the web app at the root. The local app serves all three from one port.
 */
export function localEndpoints(server: string): Endpoints {
  const origin = strip(server.trim());
  if (!isLoopbackUrl(origin)) throw new NotALocalServerError(origin);
  return { apiUrl: `${origin}/v1`, mcpUrl: `${origin}/mcp`, webUrl: origin };
}

/**
 * The server `init` sets this machine up against. A named `--local`/`--server`
 * stands as given.
 * A local setup nobody named keeps
 * the local app this machine already points at, its port included; only a
 * server elsewhere is swapped for the default local one. `harbor update`
 * re-runs a bare `init`, so this is what keeps an app on another port.
 */
export function initEndpoints(resolved: Endpoints, { named, local }: { named: boolean; local: boolean }): Endpoints {
  if (named || !local || isLoopbackUrl(resolved.apiUrl)) return resolved;
  return localEndpoints(DEFAULT_LOCAL_SERVER);
}

/** `--server` named something other than this machine. */
export class NotALocalServerError extends Error {
  constructor(server: string) {
    super(
      `--server must be the Harbor app on this machine (http://localhost, 127.0.0.1 or [::1]), not ${server}. ` +
        `The install secret is sent there, so it never leaves this machine.${CLOUD_SERVER_HINT}`
    );
    this.name = 'NotALocalServerError';
  }
}

/** An http(s) URL whose host is a loopback name, on any port. */
export function isLoopbackUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

/** The local app's address when `--server` is not given. */
export const DEFAULT_LOCAL_SERVER = 'http://localhost:4100';

/** True when the endpoints are local ones - `doctor` says so out loud. */
export function isLocalEndpoint(endpoints: Endpoints): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(endpoints.apiUrl);
}
