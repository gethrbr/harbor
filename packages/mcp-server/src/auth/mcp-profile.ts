/**
 * Which MCP surface a connection gets, resolved from how its token was minted.
 * Mirror of `packages/backend/src/lib/mcp/mcp-profile.ts`; tests pin both.
 *
 * - LOCAL: minted through the authenticated local setup route. All 6 tools.
 * - PUBLIC: anything else. No `revoke_learning`, which the backend refuses here.
 * LOCAL is an allowlist: an unlisted, missing or new provider resolves to the
 * restricted profile. The list is hand-copied into two packages because
 * `McpConnection.provider` is a `String`, not an enum.
 */

export type McpProfile = 'PUBLIC' | 'LOCAL';

/**
 * Every `provider` value the authenticated local setup mint can write.
 *
 * Wider than the mint enum on purpose: it says what a row is, while the enum
 * says what may be created. Older client names can still sit in a config file,
 * and removing them would take `revoke_learning` off a live connection.
 * `other` is the mint enum's default. `stdio_dev` is stamped by
 * `signMcpDevToken`, which refuses to run in production. Not here: `unknown`.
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
 * Deliberately not a `switch` with a `default:` - a default branch is the shape
 * that widens a gate by accident, and the whole contract here is that the
 * unlisted case is the restricted one.
 */
export function profileFor(provider: string | null | undefined): McpProfile {
  if (!provider) return 'PUBLIC';
  return LOCAL_PROVIDERS.has(provider) ? 'LOCAL' : 'PUBLIC';
}


/**
 * Does this connection get plain words: a client that is not a coding agent in
 * a repo, with no hook and no final-message scrape. Fail-closed like the
 * profile: a provider nobody could read counts as one.
 *
 * What it changes: the words. These clients get plain descriptions of what each
 * tool does, no orders to the model and no citation ask. The backend's copy
 * decides the reply's half.
 */
export function isPlainClient(connection: {
  readonly profile: McpProfile;
  readonly provider?: string;
}): boolean {
  return connection.profile === 'PUBLIC';
}
