// Resolve the learning-session id for an MCP connection. The learning tools
// fail with "no session context" without one.
//
// Precedence, most specific first:
//  1. the token's own session id claim, when it carries one;
//  2. the `Mcp-Session-Id` transport session (index.ts resolves again once
//     handleRequest mints it);
//  3. `jti`, reused across sessions: it only keeps the tools working for a
//     client that echoes no header, and is not an attribution key.
//
// Empty strings count as absent.
export function resolveAgentSessionId(
  jwtSessionId: string | undefined,
  mcpSessionId: string | undefined,
  jti: string | undefined,
): string | undefined {
  return jwtSessionId || mcpSessionId || jti || undefined;
}
