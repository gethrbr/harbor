// Which workspace does this bearer actually address?
//
// The workspace is stamped into the token at consent time, and a refresh
// re-mints from the refresh row, so it never changes on its own. The web app's
// switcher writes `preferences.lastWorkspaceId`; this module lets a connector
// follow it without re-running consent.
//
// `lastWorkspaceId` is a preference anyone can write, never a grant: the access
// check below decides. The backend's `resolveMcpProxyIdentity` checks the
// workspace again on every proxy call, and every tool goes through
// `/v1/mcp-proxy/*`, so a bug here alone cannot hand anyone a workspace. That is
// also why the short cache below is safe.
import {
  type McpProfile,
} from './mcp-profile.js';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { type UserWorkspace, workspacesOf } from './user-workspaces.js';

/**
 * How long a resolution is reused before the preference is re-read.
 *
 * The cost of being stale is bounded and small: a user who switches workspace
 * in the web app sees the connector follow within this window rather than
 * instantly. The cost of not caching is a DB read on every single MCP request,
 * on the hot path of `verifyAccessToken`.
 *
 * This is a freshness knob, not a security one. Raising it cannot widen
 * access - the proxy re-checks access per request regardless of what this
 * returns - it only lengthens how long a switch takes to show up.
 */
const CACHE_TTL_MS = 30_000;

export interface ActiveWorkspace {
  readonly workspaceId: string;
  /** Display name, for stamping into tool results. Never used for authz. */
  readonly name: string | undefined;
  /** True when the preference moved us off the token's minted workspace. */
  readonly switched: boolean;
}

interface CacheEntry {
  readonly value: ActiveWorkspace;
  readonly expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Keyed on both: the same user on two tokens may sit on different workspaces. */
function cacheKey(userId: string, tokenWorkspaceId: string): string {
  return `${userId}:${tokenWorkspaceId}`;
}

/** Test seam - the cache would otherwise leak state between cases. */
export function clearActiveWorkspaceCache(): void {
  cache.clear();
}

/**
 * Resolve the workspace this request should address.
 *
 * Falls back to `tokenWorkspaceId` on every uncertainty - no preference set, a
 * non-string value, a workspace the user is not in, or a DB error. The token's
 * own claim is the floor, and it is a workspace consent was explicitly given
 * for, so falling back is always at least as safe as proceeding.
 */
export async function resolveActiveWorkspace(
  userId: string | undefined,
  tokenWorkspaceId: string,
): Promise<ActiveWorkspace> {
  const fallback: ActiveWorkspace = {
    workspaceId: tokenWorkspaceId,
    name: undefined,
    switched: false,
  };
  if (!userId || !tokenWorkspaceId) return fallback;

  const key = cacheKey(userId, tokenWorkspaceId);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  let resolved: ActiveWorkspace;
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { preferences: true },
    });
    resolved = user
      ? pickWorkspace(
          { preferences: user.preferences, workspaces: await workspacesOf(userId) },
          tokenWorkspaceId,
        )
      : fallback;
  } catch (err) {
    // Fail to the TOKEN's workspace, never to "no workspace" and never to
    // the preference. A DB blip must not silently retarget a connector.
    logger.warn('Active-workspace resolution failed; using the token claim', {
      userId,
      tokenWorkspaceId,
      err: err instanceof Error ? err.message : String(err),
    });
    resolved = fallback;
  }

  cache.set(key, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
  return resolved;
}

interface UserWithWorkspaces {
  readonly preferences: unknown;
  readonly workspaces: readonly UserWorkspace[];
}

/**
 * The access check: the preference counts only for a workspace the person is in.
 */
function pickWorkspace(
  user: UserWithWorkspaces,
  tokenWorkspaceId: string,
): ActiveWorkspace {
  const nameOf = (id: string): string | undefined =>
    user.workspaces.find((w) => w.workspaceId === id)?.name ?? undefined;

  const prefs = user.preferences;
  const lastWorkspaceId =
    prefs && typeof prefs === 'object' && 'lastWorkspaceId' in prefs
      ? (prefs as { lastWorkspaceId?: unknown }).lastWorkspaceId
      : undefined;

  if (typeof lastWorkspaceId !== 'string' || lastWorkspaceId === tokenWorkspaceId) {
    return { workspaceId: tokenWorkspaceId, name: nameOf(tokenWorkspaceId), switched: false };
  }

  // The line that makes a user-writable field safe to read.
  const isMember = user.workspaces.some((w) => w.workspaceId === lastWorkspaceId);
  if (!isMember) {
    logger.warn('lastWorkspaceId names a workspace the user is not in: ignoring', {
      lastWorkspaceId,
      tokenWorkspaceId,
    });
    return { workspaceId: tokenWorkspaceId, name: nameOf(tokenWorkspaceId), switched: false };
  }

  return { workspaceId: lastWorkspaceId, name: nameOf(lastWorkspaceId), switched: true };
}

/**
 * Does this connection follow the user's web-app workspace selection?
 *
 * Only a PUBLIC connection does: nothing else can change its workspace. The
 * CLI chooses a workspace by re-minting, and following the browser would
 * retarget a terminal without warning.
 * `active-workspace.test.ts` pins this, so widening it is a deliberate change.
 */
export function followsUserSelection(profile: McpProfile, provider: string | undefined): boolean {
  void provider;
  return profile === 'PUBLIC';
}
