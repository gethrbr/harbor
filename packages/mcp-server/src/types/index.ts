import type { McpProfile } from '../auth/mcp-profile.js';

export interface AgentContext {
  agentId: string;
  workspaceId: string;
  /**
   * Display name of the workspace being served. Present so tool results can
   * say which workspace answered - an empty document list that reads "no
   * documents in Acme" is a fact, where a bare empty list is a question.
   *
   * Never an authorization input. Access is decided by
   * `resolveActiveWorkspace` and re-decided by the backend proxy; this is only
   * ever rendered.
   */
  workspaceName?: string;
  agentName: string;
  /**
   * Which MCP surface this connection gets: `LOCAL` (7 tools) or
   * `PUBLIC` (5). Resolved from how the token was minted, never chosen by the
   * caller - see `auth/mcp-profile.ts`.
   *
   * Required, not optional, and that is load-bearing. An absent profile
   * must be a compile error rather than a silent `LOCAL`: every future path
   * that builds an `AgentContext` is forced to say which surface it is, and the
   * only honest answers are "the token said so" or "PUBLIC".
   */
  profile: McpProfile;
  /**
   * The provider the token was minted for, from the
   * same rung that resolved `profile` (the signed claim, else the connection
   * row). `undefined` when neither could say.
   *
   * Read by `followsUserSelection` and nothing else: it is what keeps
   * a key minted for one workspace on that workspace. Never an authorization input beyond that.
   */
  provider?: string;
  userId?: string;
  jti?: string;
  /**
   * Raw Bearer JWT the caller authenticated with. Tools forward
   * this verbatim on backend `/v1/mcp-proxy/*` calls so the backend can
   * re-verify the JWT instead of trusting body-supplied identity. Only
   * populated for HTTP-transport calls; stdio mode (legacy, dev-only)
   * leaves it undefined.
   */
  rawToken?: string;
  /**
   * The id KG write-back tools group a session's learnings under, forwarded on
   * proxy bodies so the backend can scope staged_memory_chunks rows by the
   * originating session. Resolved by `resolveAgentSessionId`: the token's
   * session id claim, else the transport session (WK), else `jti`.
   *
   * Not an attribution key. Its `jti` tail is reused per user+workspace
   * for ~15 days, so it is deliberately never sent as `x-mcp-session-id` - see
   * `mcpSessionId`. Stdio mode resolves it from `jti` alone.
   */
  sessionId?: string;
  /**
   * The Streamable-HTTP transport session, i.e. the value the client
   * echoes back as `Mcp-Session-Id` on every post-`initialize` request. Assigned
   * in-band by `transport.handleRequest`, so it is populated on the SAME
   * agentContext object after that call returns, not before it.
   *
   * This is the attribution key, and it is separate from `sessionId` on
   * purpose: it is present only when it is genuinely per-session. A bundle
   * numbered `[#n]` against anything coarser would let one session resolve
   * another's ordinals. Undefined, so this surface is honestly unmeasured, which
   * is a number we render rather than a gap we paper over.
   */
  mcpSessionId?: string;
  /**
   * The MCP client's self-reported `clientInfo.name` from the `initialize`
   * params ("claude-code", "cursor", …). The surface axis of
   * `attributionCoverage`: sanitized at capture,
   * forwarded as `x-mcp-client`, and stored on the served-set row.
   *
   * Self-reported and therefore a label, never an authorization input.
   */
  clientName?: string;
  /**
   * The git remote origin URL of the repo this session is running in.
   * `record_learning` and `get_knowledge` forward it so the backend can resolve
   * the bound space from the `RepoBinding`, a fact rather than a recency guess.
   *
   * Filled on both transports: stdio reads the process CWD (`stdio-dev.ts`); HTTP
   * takes the `x-harbor-origin` header the CLI writes (`extractOriginHeader`).
   * Undefined for a non-git directory, and for a session launched from a
   * subdirectory (Claude Code keys projects by launch directory, we write the root).
   */
  originUrl?: string;
}
