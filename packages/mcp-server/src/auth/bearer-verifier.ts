// Verifying a Harbor bearer on `/mcp`: the check every client's token gets, in
// both editions. The local edition verifies the bearers the CLI writes with
// this alone.

import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { AuthError as McpAuthError } from './auth.js';
import { authenticateMcpToken, resignMcpTokenForWorkspace } from './mcp-token.js';
import { followsUserSelection, resolveActiveWorkspace } from './active-workspace.js';
import { logger } from '../lib/logger.js';

// ---------------------------------------------------------------------------
// Helper: extract exp from raw JWT without full verification
// ---------------------------------------------------------------------------

function extractExp(token: string): number {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid JWT format');
  const padded = parts[1] + '='.repeat((4 - (parts[1].length % 4)) % 4);
  const payload = JSON.parse(
    Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
  ) as { exp?: number };
  return payload.exp ?? 0;
}

/**
 * Non-secret claims of a bearer that was refused, for the log line below.
 *
 * `authenticateMcpToken` distinguishes several refusal reasons; the reason is
 * the diagnosis and these claims say which token carried it. Only the payload
 * is decoded (it is base64, not a secret). The signature and the token are
 * never read or logged. `jti` is an identifier, not a credential.
 */
export function describeRejectedToken(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    // Not JWT-shaped at all. Report the shape, never the bytes.
    return { shape: `${parts.length} segment(s)`, length: token.length };
  }
  try {
    const padded = parts[1] + '='.repeat((4 - (parts[1].length % 4)) % 4);
    const payload = JSON.parse(
      Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
    ) as Record<string, unknown>;
    const exp = typeof payload.exp === 'number' ? payload.exp : undefined;
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      shape: 'jwt',
      type: payload.type,
      provider: payload.provider,
      jti: payload.jti,
      clientId: payload.clientId,
      // Presence, not value - a workspace id in a refusal log is noise, but
      // "the claim was missing" is the answer to 'Incomplete token claims'.
      hasSub: Boolean(payload.sub),
      hasWorkspaceId: Boolean(payload.workspaceId),
      exp,
      // Signed so the sign tells you the direction: positive = already expired.
      expiredBySeconds: exp === undefined ? undefined : nowSec - exp,
    };
  } catch {
    return { shape: 'jwt', payload: 'undecodable' };
  }
}

export async function verifyHarborBearer(token: string): Promise<AuthInfo> {
  let agentContext;
  try {
    agentContext = await authenticateMcpToken(`Bearer ${token}`);
  } catch (err) {
    if (err instanceof McpAuthError) {
      // Log the refusal with the reason and the token's non-secret claims.
      logger.warn('MCP bearer REFUSED', {
        reason: err.message,
        ...describeRejectedToken(token),
      });
      throw new InvalidTokenError(err.message);
    }
    // Not an auth failure: a bug or an outage in the verify path. It reaches
    // the client as the same opaque 401, so say so on the way out.
    logger.error('MCP bearer check threw a NON-auth error', err);
    throw err;
  }
  const exp = extractExp(token);

  // Resolve the user's current workspace per request, so the web app's
  // switcher reaches the connector. `/v1/mcp-proxy/*` reads identity from the
  // forwarded JWT, so the bearer is re-signed too. Only public (connector)
  // clients follow the selection; the CLI re-mints instead.
  const active =
    followsUserSelection(agentContext.profile, agentContext.provider)
      ? await resolveActiveWorkspace(agentContext.userId, agentContext.workspaceId)
      : { workspaceId: agentContext.workspaceId, name: undefined, switched: false };
  const effectiveToken = active.switched
    ? resignMcpTokenForWorkspace(token, active.workspaceId)
    : undefined;
  if (active.switched) {
    logger.info('Serving the user-selected workspace, not the minted one', {
      minted: agentContext.workspaceId.slice(0, 8),
      active: active.workspaceId.slice(0, 8),
      name: active.name,
    });
  }

  return {
    token,
    clientId: agentContext.agentId,
    scopes: [],
    expiresAt: exp,
    extra: {
      agentId: agentContext.agentId,
      workspaceId: active.workspaceId,
      workspaceName: active.name,
      // Only set when the workspace actually moved, so the ordinary path
      // still forwards the caller's own header bearer untouched.
      effectiveToken,
      agentName: agentContext.agentName,
      userId: agentContext.userId,
      jti: agentContext.jti,
      // The profile `authenticateMcpToken` resolved.
      profile: agentContext.profile,
      // The token's own session id, when it carries one, so `record_learning`
      // writes the right sourceSessionId.
      sessionId: agentContext.sessionId,
    },
  };
}

/** The verifier `requireBearerAuth` is given when the edition has no OAuth server. */
export const harborBearerVerifier: OAuthTokenVerifier = {
  verifyAccessToken: verifyHarborBearer,
};
