// Builds the headers MCP tool fetches send to the backend `/v1/mcp-proxy/*`
// endpoints. The backend re-verifies the forwarded Bearer JWT and ignores
// body-supplied identity; `x-mcp-secret` is only a second presence check.
// `rawToken` is omitted only in stdio mode.
//
// Callers treat `MCP_SECRET` by route. Routes below `authMiddleware` in
// `backend/routes/mcp-proxy.routes.ts` (`get_knowledge`, `search_knowledge`,
// `fetch_source_ref`) require it, so those tools hard-fail without it. The
// `/session-learnings/*` routes sit above it and use the Bearer alone, so
// those tools send `?? ''`.

import type { AgentContext } from '../types/index.js';

export interface ProxyHeadersInput {
  ctx: AgentContext;
  mcpSecret: string;
}

export function buildProxyHeaders(input: ProxyHeadersInput): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-mcp-secret': input.mcpSecret,
    // This server reads the fact kind under its current name (`FACT`), so the
    // backend need not speak the old one to it.
    'x-harbor-wire': 'fact',
  };
  if (input.ctx.rawToken) {
    headers['Authorization'] = `Bearer ${input.ctx.rawToken}`;
  }
  // Attribution key for surfaces whose token has no session id claim; a
  // static bearer cannot carry one, so it rides the request. `mcpSessionId`,
  // not `sessionId`, because the latter falls back to `jti`, which is reused
  // across sessions. Absent means the recall is unattributable.
  if (input.ctx.mcpSessionId) {
    headers['x-mcp-session-id'] = input.ctx.mcpSessionId;
  }
  // The surface axis of `attributionCoverage`: a client-reported label,
  // sanitized at `initialize`, never an authorization input.
  if (input.ctx.clientName) {
    headers['x-mcp-client'] = input.ctx.clientName;
  }
  return headers;
}
