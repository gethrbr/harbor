import { createHmac, timingSafeEqual } from 'node:crypto';
import { AuthError } from './auth.js';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import type { AgentContext } from '../types/index.js';
import { type McpProfile, profileFor } from './mcp-profile.js';

export interface McpTokenPayload {
  sub: string;
  workspaceId: string;
  agentName: string;
  /** Optional in practice: `authenticateMcpToken` reads `payload.userId || undefined`. */
  userId?: string;
  type: string;
  exp: number;
  iat: number;
  jti?: string;
  /**
   * The `McpConnection.provider` this token was minted for, stamped by the
   * mint that knows it. Present means the profile resolves with no DB read.
   * The claim sits inside the HMAC, so only our own mints can write it.
   * Absent means an older token (they live up to 365 days), and the profile
   * falls back to reading the connection row.
   */
  provider?: string;
}

function base64UrlDecode(str: string): Buffer {
  const padded = str + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// Must be >= the longest-lived MCP token (365 days). It bounds the blacklist
// entry TTL, the cleanup eviction and the loadRevokedJtisFromDb cutoff. If it
// were shorter, a revoked token's entry would expire while the token's own
// `exp` is still in the future, and the token would validate again.
const TOKEN_MAX_LIFETIME_SECONDS = 365 * 24 * 60 * 60;

// Value = token expiry as unix seconds. Cleanup evicts entries whose tokens
// have expired (no point blacklisting a token that can't validate anyway).
const jtiBlacklist = new Map<string, number>();

setInterval(() => {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [jti, tokenExp] of jtiBlacklist) {
    if (nowSec > tokenExp) jtiBlacklist.delete(jti);
  }
}, 60_000);

export function revokeJti(jti: string): void {
  jtiBlacklist.set(jti, Math.floor(Date.now() / 1000) + TOKEN_MAX_LIFETIME_SECONDS);
}

export function revokeJtis(jtis: string[]): void {
  const expiry = Math.floor(Date.now() / 1000) + TOKEN_MAX_LIFETIME_SECONDS;
  for (const jti of jtis) {
    jtiBlacklist.set(jti, expiry);
  }
}

// Exposed so the SSE re-poll path and the periodic session sweeper in
// `index.ts` can short-circuit revoked sessions without re-parsing/re-verifying
// the JWT. `authenticateMcpToken` already consults `jtiBlacklist` directly,
// but the long-lived SSE session lives between bearer checks; the sweeper
// uses this to force-close streams whose jti flipped to revoked mid-stream.
export function isJtiRevoked(jti: string): boolean {
  return jtiBlacklist.has(jti);
}

export async function loadRevokedJtisFromDb(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - TOKEN_MAX_LIFETIME_SECONDS * 1000);
    const revoked = await prisma.mcpConnection.findMany({
      where: {
        revokedAt: { not: null },
        createdAt: { gte: cutoff },
      },
      select: { tokenJti: true, createdAt: true },
    });

    for (const row of revoked) {
      const tokenExp = Math.floor(row.createdAt.getTime() / 1000) + TOKEN_MAX_LIFETIME_SECONDS;
      jtiBlacklist.set(row.tokenJti, tokenExp);
    }

    logger.info(`Loaded ${revoked.length} revoked JTIs into blacklist`);
  } catch (err) {
    logger.error('Failed to load revoked JTIs from DB:', err);
  }
}

let syncInterval: ReturnType<typeof setInterval> | null = null;

// Re-sync every minute. The backend pushes revocations through
// /internal/revoke-jti, but a dropped push would leave a revoked token usable;
// this caps that window. The scan is a single indexed read of revokedAt.
export function startBlacklistSync(intervalMs = 60 * 1000): void {
  if (syncInterval) return;
  syncInterval = setInterval(() => {
    loadRevokedJtisFromDb().catch((err) => {
      logger.error('Blacklist sync failed:', err);
    });
  }, intervalMs);
}

/**
 * Stop the periodic refresh so the process can reach `exit`.
 *
 * Symmetric with `startBlacklistSync` and idempotent: the shutdown path can be
 * entered from SIGTERM and from SIGINT, and a second call must be a no-op
 * rather than a throw.
 */
export function stopBlacklistSync(): void {
  if (!syncInterval) return;
  clearInterval(syncInterval);
  syncInterval = null;
}

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AuthError('JWT_SECRET not configured');
  }
  return secret;
}

function base64UrlEncode(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** Signs a claim set with `JWT_SECRET` as an HS256 JWT, the shape `authenticateMcpToken` verifies. */
export function signMcpJwt(payload: object): string {
  const secret = getJwtSecret();
  const headerB64 = base64UrlEncode(
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8'),
  );
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  return `${headerB64}.${payloadB64}.${base64UrlEncode(signature)}`;
}

/**
 * Re-sign a verified token against a different workspace, preserving every
 * other claim. The backend takes identity from the forwarded JWT, so the
 * bearer itself has to name the new workspace.
 *
 * `jti` and `provider` are preserved (revocation, the connection lookup and
 * the MCP profile key on them), and `iat`/`exp` pass through, so this cannot
 * extend a token's life. The caller must already have passed
 * `authenticateMcpToken`. The backend re-checks workspace access on every
 * call, so a wrong `workspaceId` yields a 403, not data.
 */
export function resignMcpTokenForWorkspace(
  verifiedToken: string,
  workspaceId: string,
): string {
  const parts = verifiedToken.split('.');
  if (parts.length !== 3) {
    throw new AuthError('resignMcpTokenForWorkspace expects a verified JWT');
  }

  // Decode-and-swap rather than rebuild field-by-field. Rebuilding drops
  // any claim the rebuilder forgot - `provider` is a live example, and it is
  // not on `AgentContext` to copy from. Swapping one
  // key means a claim added later is preserved by default instead of
  // vanishing the moment a workspace switch is active.
  const payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8')) as Record<
    string,
    unknown
  >;
  payload.workspaceId = workspaceId;
  return signMcpJwt(payload);
}

function verifyHmacSignature(headerB64: string, payloadB64: string, signatureB64: string, secret: string): void {
  const expectedSig = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();

  const actualSig = base64UrlDecode(signatureB64);

  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new AuthError('Invalid token signature');
  }
}

export async function authenticateMcpToken(authHeader: string | undefined): Promise<AgentContext> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AuthError('Missing or invalid Authorization header');
  }

  const token = authHeader.slice(7);
  const secret = getJwtSecret();

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AuthError('Invalid token format');
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  verifyHmacSignature(headerB64, payloadB64, signatureB64, secret);

  let payload: McpTokenPayload;
  try {
    payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as McpTokenPayload;
  } catch {
    throw new AuthError('Invalid token payload');
  }

  if (payload.type !== 'mcp') {
    throw new AuthError('Invalid token type');
  }

  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
    throw new AuthError('Token expired');
  }

  if (!payload.sub || !payload.workspaceId || !payload.agentName) {
    throw new AuthError('Incomplete token claims');
  }

  if (payload.jti && jtiBlacklist.has(payload.jti)) {
    throw new AuthError('Token has been revoked');
  }

  const { profile, provider } = await resolveProvenance(payload);

  return {
    agentId: payload.sub,
    workspaceId: payload.workspaceId,
    agentName: payload.agentName,
    profile,
    provider,
    userId: payload.userId || undefined,
    jti: payload.jti || undefined,
  };
}

interface TokenProvenance {
  profile: McpProfile;
  /** The provider that decided `profile`; `undefined` when neither rung could say. */
  provider?: string;
}

/**
 * Resolve this token's MCP profile. Claim first, connection row second,
 * `PUBLIC` last; every failure mode lands on the last rung.
 *
 * The provider that decided it is returned beside it, from the same rung, so
 * `followsUserSelection` can tell a workspace's own key from the connector
 * without a second read.
 *
 * Revocation is not re-checked here: `authenticateMcpToken` already rejects on
 * `jtiBlacklist`, which is the single revocation control.
 */
async function resolveProvenance(payload: McpTokenPayload): Promise<TokenProvenance> {
  if (payload.provider) {
    return { profile: profileFor(payload.provider), provider: payload.provider };
  }

  if (!payload.jti) {
    logger.warn('MCP token carries neither a provider claim nor a jti: resolving PUBLIC profile');
    return { profile: 'PUBLIC' };
  }

  try {
    const connection = await prisma.mcpConnection.findUnique({
      where: { tokenJti: payload.jti },
      select: { provider: true },
    });
    if (!connection) {
      // Never LOCAL. Unlike the backend's `isTokenRevoked` (where an absent row
      // means "we lost the audit trail", not "the user revoked"), an absent row
      // here means we cannot prove this token was minted locally - and the
      // restricted profile is the honest answer to that.
      logger.warn(
        `No McpConnection row for jti ${payload.jti.slice(0, 8)}...: resolving PUBLIC profile`,
      );
      return { profile: 'PUBLIC' };
    }
    return { profile: profileFor(connection.provider), provider: connection.provider };
  } catch (err) {
    logger.error('Failed to resolve MCP profile; falling back to PUBLIC:', err);
    return { profile: 'PUBLIC' };
  }
}
