/**
 * Which MCP surface a bearer gets, resolved from how its token was minted.
 * This is the authoritative half.
 *
 * The enforcement lives here and not only in the MCP server's tool menu.
 * `mcp-proxy.routes.ts` has two halves: routes registered before
 * `router.use(authMiddleware)` (such as `/session-learnings/record`, `/revoke`
 * and `GET /session-learnings`) need no `x-mcp-secret`, so any holder of a
 * valid MCP bearer can call them directly whether or not the MCP server
 * registered the matching tool. Withholding a tool stops the model; only this
 * module stops the bearer.
 *
 * The secret-gated half is where the tool menu is a real gate against a
 * prompt-injected model running inside the process that holds the secret.
 * Both halves get the check; neither alone is enough.
 *
 * Hand-copied mirror of `packages/mcp-server/src/auth/mcp-profile.ts`. The two
 * must agree. There is no shared TS package between backend and mcp-server,
 * and `McpConnection.provider` is a `String` rather than a Prisma enum, so the
 * list cannot be derived. `__tests__/security/mcp-profile.test.ts` pins the
 * exact list in each package so the copies cannot drift silently.
 */

export type McpProfile = 'PUBLIC' | 'LOCAL';

/**
 * Every `provider` value the authenticated local setup mint can write, via
 * `POST /workspaces/:workspaceId/context/setup/token`. That route sits behind
 * the workspace access check, so a person in the workspace was present at a machine they
 * control and the bearer landed in a config file on that machine.
 *
 * Access is decided by how the token was minted, not by which client name
 * was typed, so a user's surface never depends on a dropdown label.
 *
 * This list is wider than the mint enum in
 * `lib/validations/mcp-setup.validation.ts` on purpose. That enum says what may
 * be created; this list says what an existing row is. A provider the mint
 * enum omits may still sit in a config file, and removing it here would
 * silently take `revoke_learning` off a live connection. Remove a value only
 * when no such rows remain.
 *
 * `other` is the mint enum's default, so a local mint that omits `provider`
 * lands there. Dropping it would take tools from clients that never named
 * themselves.
 *
 * `stdio_dev` is `signMcpDevToken`'s claim (mcp-server). That function refuses
 * to run with `NODE_ENV=production` and is the one identity with no
 * `McpConnection` row to read.
 *
 * Not here: `unknown`, the `schema.prisma` default.
 */
export const LOCAL_PROVIDERS: ReadonlySet<string> = new Set([
  'claude_code',
  'cursor',
  'windsurf',
  'codex',
  'copilot',
  'gemini_cli',
  'opencode',
  'antigravity',
  'other',
  'stdio_dev',
]);

/**
 * Resolve a profile from a `McpConnection.provider` value.
 *
 * An allowlist of LOCAL, never a denylist of PUBLIC: a missing row, a
 * null, an empty string, `'unknown'` and any new provider all land in the
 * restricted profile. Deliberately not a `switch` with a `default:`, because a
 * default branch widens a gate by accident.
 */
export function profileFor(provider: string | null | undefined): McpProfile {
  if (!provider) return 'PUBLIC';
  return LOCAL_PROVIDERS.has(provider) ? 'LOCAL' : 'PUBLIC';
}

/**
 * Does this connection get plain words: a client that is not a coding agent in
 * a repo. Fail-closed like the profile: a provider nobody could read counts as
 * one.
 *
 * What it changes: the words of a recall. Such a client has no repo, no hook
 * and no final-message scrape, so it gets no citation ask and no line about
 * binding a repo. Mirror of the MCP server's `auth/mcp-profile.ts`, which
 * decides the tool text's half. A label only, never an authorization input.
 */
export function isPlainClient(connection: {
  readonly profile: McpProfile;
  readonly provider?: string | null;
}): boolean {
  return connection.profile === 'PUBLIC';
}

/**
 * Why a PUBLIC (restricted) bearer may reach a token-authenticated endpoint.
 *
 * The default is the *restrictive* one, so a new endpoint added to a
 * controller that carries this parameter is gated by forgetting, not by
 * remembering. A closed union rather than a free-text string keeps an allowance
 * a diff someone argues for in review.
 */
export type PublicProfilePolicy =
  | { readonly public: 'deny' }
  | {
      readonly public: 'allow';
      /** One line naming the endpoint and the argument. For humans, in review. */
      readonly note: string;
    };

/**
 * The default. Named rather than inlined so a call site reads as a decision.
 */
export const DENY_PUBLIC: PublicProfilePolicy = { public: 'deny' };

/** Build an allowance. The note is the point - see the union. */
export function allowPublic(note: string): PublicProfilePolicy {
  return { public: 'allow', note };
}
