// The repo a remote MCP session runs in, off an HTTP header.
//
// The stdio entrypoint reads `git remote` from its cwd; a remote transport has
// no cwd. `harbor init` and `harbor bind` write the repo's normalised origin
// into the space's `mcpServers` entry, so it arrives with every request from
// config, with no model involved. Without it a capture reaches the backend with
// no repo identity.
//
// The client sets it, so it is a label, never an authorization input. It is
// resolved only against the workspace's own `RepoBinding` rows, so a forged
// origin resolves to nothing.

/** The header the CLI writes. KEEP IN SYNC with `cli/src/providers/claude.ts#ORIGIN_HEADER`. */
export const ORIGIN_HEADER = 'x-harbor-origin';

/**
 * Matches the backend's own `originUrl` bound. Longer is not truncated but
 * REFUSED: a clipped git remote is a string that resolves to no binding while
 * looking like a stated origin, and "we could not read your repo" has to stay
 * distinguishable from "your repo is not bound".
 */
const MAX_ORIGIN = 1024;

/**
 * Blank resolves to `undefined`, not `''`. Every caller tests truthiness, and an
 * empty string that survived would be forwarded as a *stated* origin matching no
 * binding rather than as the absence of one - the same two-meanings-in-one-value
 * confusion that `scopeUnresolved` exists to undo one layer down.
 */
export function readOriginHeader(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_ORIGIN) return undefined;
  return trimmed;
}
