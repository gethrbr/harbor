import { isJtiRevoked } from './mcp-token.js';

export type SessionAuthStatus = 'ok' | 'revoked' | 'expired';

export interface SessionAuthClaims {
  jti?: string;
  tokenExp?: number;
}

// Is this SSE session's bearer still valid? Used by the per-request gate and
// the periodic sweep in `index.ts`: bearer middleware checks each HTTP request,
// and this covers the time an SSE stream stays open between them. 'ok' when no
// jti is recorded (the dev path, with nothing to revoke) and no `tokenExp` is
// recorded or it is in the future. `nowMs` is a parameter, so tests need no
// fake clock.
export function evaluateSessionAuth(
  claims: SessionAuthClaims,
  nowMs: number,
): SessionAuthStatus {
  if (claims.jti && isJtiRevoked(claims.jti)) return 'revoked';
  if (claims.tokenExp && claims.tokenExp * 1000 <= nowMs) return 'expired';
  return 'ok';
}
