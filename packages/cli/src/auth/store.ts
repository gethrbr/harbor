// `~/.harbor/auth.json` - the CLI's credential store.
//
// A `0600` file, not the OS keychain, and `doctor` says so out loud rather
// than letting the user assume otherwise. That is the same choice `gh`, `npm`
// and `aws` make: a keychain needs a native module (which ends the zero-runtime
// -dependency budget and the `npx` install path), and on Linux it needs a
// running secret service that headless boxes do not have. What it buys over a
// `0600` file is protection against a local attacker who can already read files
// as this user - a threat model in which the agent's own config, holding the
// same bearer, is equally exposed.

import { readFileSync } from 'node:fs';
import { chmod, readFile } from 'node:fs/promises';

import { updateFileLocked } from '../lock.js';
import { authFile } from '../paths.js';

export interface StoredAuth {
  /** 7-day runner JWT - authorises minting, refreshing, and workspace reads. */
  readonly runnerToken: string;
  /** Workspace the MCP token is scoped to. */
  readonly workspaceId: string;
  readonly workspaceName: string;
  /** The API this credential belongs to; a changed endpoint invalidates it. */
  readonly apiUrl: string;
  /**
   * The MCP server and the web app that go with `apiUrl`, saved with the
   * sign-in so later runs reach the same server with nothing exported
   * Absent in older files, which resolve to the default endpoints.
   */
  readonly mcpUrl?: string;
  readonly webUrl?: string;
  /**
   * `'local'` when this is a sign-in to the Harbor app on this machine
   * (`harbor login --local`). The CLI and the hooks speak to one person then.
   */
  readonly edition?: 'local';
  /** ISO timestamp of the sign-in, for `doctor`'s expiry line. */
  readonly signedInAt: string;
  /** Last successful MCP mint - the agent config holds the token itself. */
  readonly mcpMintedAt?: string;
  readonly mcpConnectionId?: string;
}

export interface LoginResult {
  readonly auth: StoredAuth;
  readonly reused: boolean;
}

function parse(raw: string): StoredAuth | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.runnerToken !== 'string' ||
    typeof obj.workspaceId !== 'string' ||
    typeof obj.apiUrl !== 'string'
  ) {
    return null;
  }
  return {
    runnerToken: obj.runnerToken,
    workspaceId: obj.workspaceId,
    workspaceName:
      typeof obj.workspaceName === 'string' ? obj.workspaceName : obj.workspaceId,
    apiUrl: obj.apiUrl,
    mcpUrl: typeof obj.mcpUrl === 'string' ? obj.mcpUrl : undefined,
    webUrl: typeof obj.webUrl === 'string' ? obj.webUrl : undefined,
    ...(obj.edition === 'local' ? { edition: 'local' as const } : {}),
    signedInAt: typeof obj.signedInAt === 'string' ? obj.signedInAt : '',
    mcpMintedAt: typeof obj.mcpMintedAt === 'string' ? obj.mcpMintedAt : undefined,
    mcpConnectionId:
      typeof obj.mcpConnectionId === 'string' ? obj.mcpConnectionId : undefined,
  };
}

/**
 * True when `auth.json` is there but is not a sign-in (cut short, hand-edited, unreadable):
 * the machine reads as signed out, and the person needs to hear why. A missing file is false.
 */
export function authFileDamaged(): boolean {
  let raw: string;
  try {
    raw = readFileSync(authFile(), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return parse(raw) === null;
}

/** The stored credential, or null when absent/unreadable/malformed. */
export async function readAuth(): Promise<StoredAuth | null> {
  try {
    return parse(await readFile(authFile(), 'utf8'));
  } catch {
    return null;
  }
}


/**
 * A credential and the workspace it addresses.
 */
export interface Credentials {
  readonly runnerToken: string;
  readonly workspaceId: string;
  /** Which arm answered - `doctor` and `sync` say so, so the user can tell. */
  readonly source: 'env' | 'file';
}


export async function resolveCredentials(
): Promise<Credentials | null> {

  const stored = await readAuth();
  if (!stored) return null;
  return {
    runnerToken: stored.runnerToken,
    workspaceId: stored.workspaceId,
    source: 'file',
  };
}


export async function writeAuth(auth: StoredAuth): Promise<void> {
  await updateFileLocked(authFile(), () => `${JSON.stringify(auth, null, 2)}\n`);
  // `writeFileAtomic` creates with 0600, but a pre-existing file keeps its own
  // mode through a rename - so re-assert it rather than assume.
  await chmod(authFile(), 0o600).catch(() => undefined);
}

/**
 * `writeAuth` for a caller that read the sign-in earlier and changed only other
 * fields (the workspace, the MCP breadcrumbs).
 *
 * A hook or `harbor daily` may renew the runner token while such a caller
 * waits on the network or a prompt. Writing the held copy back would put the old
 * token on disk, and the server ends a token that is renewed twice, so the next
 * renewal would sign this machine out. The token on disk at write time wins when it is a later
 * one of the same account on the same API; everything else is the caller's.
 */
export async function writeAuthKeepingRenewedToken(auth: StoredAuth): Promise<void> {
  await updateFileLocked(authFile(), (existing) => {
    const onDisk = parse(existing);
    const runnerToken =
      onDisk !== null && isLaterRenewal(onDisk, auth) ? onDisk.runnerToken : auth.runnerToken;
    return `${JSON.stringify({ ...auth, runnerToken }, null, 2)}\n`;
  });
  await chmod(authFile(), 0o600).catch(() => undefined);
}

/** Is `onDisk`'s token a later one for the same person and API than `held`'s? */
function isLaterRenewal(onDisk: StoredAuth, held: StoredAuth): boolean {
  if (onDisk.apiUrl !== held.apiUrl || onDisk.runnerToken === held.runnerToken) return false;
  const disk = decodeJwtClaims(onDisk.runnerToken);
  const mine = decodeJwtClaims(held.runnerToken);
  return (
    disk !== null &&
    mine !== null &&
    typeof disk.sub === 'string' &&
    disk.sub === mine.sub &&
    typeof disk.iat === 'number' &&
    typeof mine.iat === 'number' &&
    disk.iat > mine.iat
  );
}

export async function clearAuth(): Promise<void> {
  await updateFileLocked(authFile(), () => '');
}

/**
 * Decode a JWT's claims without verifying it.
 *
 * Verification is the server's job and we have no key. This exists so `doctor`
 * can print an expiry, which is a UI concern: a client that trusted these
 * claims for a security decision would be wrong, and none here does.
 */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    const claims = JSON.parse(json) as unknown;
    return claims !== null && typeof claims === 'object'
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Expiry of a JWT, or null when it carries no readable `exp`. */
export function jwtExpiry(token: string): Date | null {
  const exp = decodeJwtClaims(token)?.exp;
  return typeof exp === 'number' ? new Date(exp * 1000) : null;
}

export function isExpired(token: string, now: Date = new Date()): boolean {
  const expiry = jwtExpiry(token);
  return expiry !== null && expiry.getTime() <= now.getTime();
}
