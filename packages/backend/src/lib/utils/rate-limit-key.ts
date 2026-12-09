import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';

import { timingSafeEqualStr } from './constant-time-compare';

const MCP_PROXY_PREFIX = '/v1/mcp-proxy/';

interface McpBucketClaims {
  type?: string;
  jti?: string;
  sub?: string;
  workspaceId?: string;
}

function secretMatches(provided: string | string[] | undefined): boolean {
  const expected = process.env.MCP_SECRET;
  if (!expected || typeof provided !== 'string') return false;
  return timingSafeEqualStr(provided, expected);
}

/**
 * The MCP token a proxied call was made with, as a limiter bucket, or `null`.
 *
 * Only when BOTH hold: the call carries the MCP server's `x-mcp-secret`, and
 * its bearer verifies as an MCP token. A bearer that does not verify gets no
 * bucket of its own, so minting fake ones cannot buy a fresh limit.
 */
function mcpTokenBucket(req: Request): string | null {
  const path = req.originalUrl.split('?')[0];
  if (!path.startsWith(MCP_PROXY_PREFIX)) return null;
  if (!secretMatches(req.headers['x-mcp-secret'])) return null;

  const auth = req.headers.authorization;
  const jwtSecret = process.env.JWT_SECRET;
  if (!auth?.startsWith('Bearer ') || !jwtSecret) return null;
  try {
    const claims = jwt.verify(auth.slice(7), jwtSecret, {
      algorithms: ['HS256'],
    }) as McpBucketClaims;
    if (claims.type !== 'mcp') return null;
    if (claims.jti) return `mcp:${claims.jti}`;
    if (claims.sub && claims.workspaceId) {
      return `mcp:${claims.sub}:${claims.workspaceId}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Security: the general `/v1` limiter's key.
 *
 * The limiter keys on the client IP, but every MCP call reaches the backend
 * from the MCP server's own address. So every tenant's agents shared one
 * 1000-per-15-minute bucket, and one busy tenant answered everyone else 429.
 * A proxied call is now counted against the MCP token it was made with; every
 * other request keeps the IP key it always had. An IPv6 address is keyed by
 * its /56 network (`ipKeyGenerator`), because one IPv6 caller holds a whole
 * block and could take a fresh bucket per address otherwise.
 */
export function generalLimiterKey(req: Request): string {
  return mcpTokenBucket(req) ?? ipKeyGenerator(req.ip ?? '');
}
