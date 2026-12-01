// Identity assertion for `/v1/mcp-proxy/*` controllers.
//
// Contract:
//   1. `x-mcp-secret` is required, but is only a check that the call came
//      through the MCP server.
//   2. The caller must forward the original MCP-token Bearer JWT in
//      `Authorization: Bearer …`. Identity claims (`workspaceId`, `userId`,
//      `agentName`) come from the JWT; anything in the body is ignored.
//
// `resolveMcpProxyIdentity` returns either the verified identity or writes the
// appropriate 4xx/5xx response. Callers early-return on null.

import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { type McpProfile, profileFor } from '@/lib/mcp/mcp-profile';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

/** Where `sessionKey` came from: the MCP transport's session id. */
type SessionKeySource = 'MCP_SESSION';

export interface VerifiedMcpProxyIdentity {
  readonly workspaceId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentName: string | null;
  readonly jti: string | null;
  /**
   * The MCP surface this bearer is entitled to: `LOCAL` (the full tool
   * surface) or `PUBLIC` (the restricted one, for any other mint).
   *
   * Resolved from how the token was minted: the signed `provider` claim, else
   * the `McpConnection` row, else `PUBLIC`. The caller cannot choose it.
   *
   * Present on every identity, enforced by nothing by default. The seam that
   * gates by construction is `staging.controller#authenticate`'s
   * `publicPolicy`; a handler outside that seam has to check this field
   * explicitly.
   */
  readonly profile: McpProfile;
  /**
   * The signed `provider` claim the profile was resolved from (`claude_code`,
   * `cursor`, …), or `null` when the token carries none.
   *
   * Claim only, no row fallback. `profile` above still reads the
   * `McpConnection` row for claim-less tokens.
   *
   * Same caveat as `profile`: nothing enforces on this by default. A handler
   * that reads it is making its own gate.
   */
  readonly provider: string | null;
  /**
   * The key a served-set row, an ordinal and a citation all resolve against:
   * the `Mcp-Session-Id` the MCP server holds for this transport, forwarded as
   * `x-mcp-session-id` (`MCP_SESSION`). This is what makes Claude Code, Codex
   * and Cursor citable.
   *
   * `null` means this surface is unattributable: the caller must render
   * unnumbered, ask for no citation, and still record the serve so the
   * coverage number has a denominator.
   *
   * Never the `jti`. A token id is reused per user and workspace for days, so
   * numbering against it would let one session resolve another session's
   * ordinals, a fabricated citation.
   */
  readonly sessionKey: string | null;
  readonly sessionKeySource: SessionKeySource | null;
  /**
   * The MCP client's self-reported `clientInfo.name`, forwarded as
   * `x-mcp-client` ("claude-code", "cursor", …). The surface axis of
   * `attributionCoverage`. Null for callers that are not a foreign MCP client.
   *
   * Self-reported, so a label for measurement, never an authorization input.
   */
  readonly clientName: string | null;
  readonly tokenType: 'mcp';
  /**
   * The token's `iat` (unix seconds), for a handler that reads a second
   * person's standing (an agent's owner) and must ask the same sign-out
   * question of them.
   */
  readonly issuedAt: number | undefined;
}

interface MaybeMcpTokenClaims {
  sub?: string;
  workspaceId?: string;
  agentName?: string;
  userId?: string;
  type?: string;
  jti?: string;
  /** See `VerifiedMcpProxyIdentity.profile`. */
  provider?: string;
  iat?: number;
}

// The shape a session key must have before it reaches the session column. Tight
// enough that it cannot be path-traversed or injected downstream; a header that
// fails it is dropped, not truncated to fit.
const SESSION_KEY_PATTERN = /^[A-Za-z0-9_.#-]{1,128}$/;
const CLIENT_NAME_PATTERN = /^[A-Za-z0-9_. -]{1,64}$/;

function readHeader(req: Request, name: string): string | null {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The `Mcp-Session-Id` the MCP server is holding for this transport.
 *
 * Trust model: the value is only used as a grouping key inside the verified
 * `(workspaceId, userId)` from the JWT, and every read filters on that pair, so
 * a forged one can reach nothing but the caller's own served-set rows.
 */
function readForwardedSessionKey(req: Request): string | null {
  const value = readHeader(req, 'x-mcp-session-id');
  if (!value || !SESSION_KEY_PATTERN.test(value)) return null;
  return value;
}

function readForwardedClientName(req: Request): string | null {
  const value = readHeader(req, 'x-mcp-client');
  if (!value || !CLIENT_NAME_PATTERN.test(value)) return null;
  return value;
}

/**
 * Pulls the Bearer JWT off the request, verifies it, checks revocation, and
 * returns the verified identity. Writes the failure response and returns null on
 * any failure.
 *
 * @param options `countsAsUse: false` for a call a person makes with the
 *   agent's token, which is not the agent at work. See the activity bump.
 */
export async function resolveMcpProxyIdentity(
  req: Request,
  res: Response,
  options: { countsAsUse?: boolean } = {}
): Promise<VerifiedMcpProxyIdentity | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      success: false,
      error:
        "Forwarded MCP Bearer token required. The MCP server must forward the caller's JWT on /v1/mcp-proxy/* requests.",
    });
    return null;
  }

  const token = authHeader.slice(7);
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    logger.error('[mcp-proxy] JWT_SECRET not configured');
    res.status(500).json({ success: false, error: 'Server misconfigured' });
    return null;
  }

  let claims: MaybeMcpTokenClaims;
  try {
    claims = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
    }) as MaybeMcpTokenClaims;
  } catch {
    res
      .status(401)
      .json({ success: false, error: 'Invalid or expired forwarded token' });
    return null;
  }

  if (claims.type !== 'mcp') {
    res
      .status(401)
      .json({ success: false, error: 'Forwarded token is not an MCP token' });
    return null;
  }
  if (!claims.workspaceId || !claims.sub) {
    res
      .status(401)
      .json({ success: false, error: 'Forwarded token missing claims' });
    return null;
  }

  if (claims.jti) {
    const revoked = await serviceRegistry
      .getMcpSetupService()
      .isTokenRevoked(claims.jti);
    if (revoked) {
      res
        .status(401)
        .json({ success: false, error: 'Forwarded token revoked' });
      return null;
    }
  }

  // For mcp tokens minted via /mcp-setup/token, `sub` is the userId and
  // `userId` claim is the same value. For agent-context tokens, `sub` is
  // the ExternalAgent id while `userId` is the owning user. We treat both as the agent's
  // backend representation:
  //   - agentId  = sub
  //   - userId   = claims.userId ?? claims.sub
  const userId = claims.userId ?? claims.sub;
  const agentId = claims.sub;

  const provider =
    typeof claims.provider === 'string' && claims.provider
      ? claims.provider
      : null;

  // Bump lastActiveAt on every authenticated proxy call so injection coverage
  // reflects real recent usage. Fire-and-forget and self-guarding: the
  // underlying updateMany is a no-op when no live (userId, workspaceId)
  // connection row matches.
  // The jti says which surface made this call; bumping every connection the
  // person owns would make `lastActiveAt` useless for telling which of their
  // clients they actually use.
  // Not counted for `harbor doctor`: its loop-metrics read would otherwise tick
  // the getting-started step (`getting-started.service.ts` counts
  // `injectionCount`) whether or not an agent had ever been served.
  if (options.countsAsUse !== false) {
    serviceRegistry
      .getMcpSetupService()
      .touchLastActive(
        userId,
        claims.workspaceId,
        typeof claims.jti === 'string' ? claims.jti : undefined
      );
  }

  // Claim first (free, and signed by us), connection row second, and `PUBLIC`
  // for everything else. The row read only happens for tokens minted without
  // the claim, which can live up to 365 days.
  const profile = provider
    ? profileFor(provider)
    : claims.jti
      ? await serviceRegistry
          .getMcpSetupService()
          .resolveConnectionProfile(claims.jti)
      : 'PUBLIC';

  const forwarded = readForwardedSessionKey(req);

  return {
    workspaceId: claims.workspaceId,
    userId,
    agentId,
    agentName: claims.agentName ?? null,
    jti: claims.jti ?? null,
    profile,
    provider,
    sessionKey: forwarded,
    sessionKeySource: forwarded ? 'MCP_SESSION' : null,
    clientName: readForwardedClientName(req),
    tokenType: 'mcp',
    issuedAt: claims.iat,
  };
}
