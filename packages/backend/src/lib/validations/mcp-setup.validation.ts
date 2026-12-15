import { z } from 'zod';

import { entityId } from './common.validation';

export const workspaceParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

/**
 * What a local mint may call itself.
 *
 * This is the create list, and it is deliberately shorter than the lists that
 * recognise a provider. It answers what a new connection may be minted as, not
 * what an existing row means: `LOCAL_PROVIDERS` (`lib/mcp/mcp-profile.ts`,
 * mirrored in the MCP server) answers that and also carries `stdio_dev`.
 * The two lists are not required to match and a test pins each separately.
 *
 * Every value here has a writer: the web card passes `'claude_code'` and the
 * CLI passes `MINT_PROVIDER`'s values (`providers/detect.ts`). An accepted
 * value with no writer reads as a supported surface, so none is listed.
 *
 * Narrowing this list blocks new mints and touches no existing row: the column
 * is a plain string, not a Postgres enum, so an older value keeps resolving.
 */
const providerEnum = z.enum([
  'claude_code',
  'cursor',
  'codex',
  'copilot',
  'gemini_cli',
  'opencode',
  'antigravity',
  'other',
]);

// Only the fields the controller forwards (userId and workspaceId come from the
// request): a declared-but-unread field reads like a live input to the next
// person, which is worse than an absent one.
export const generateTokenSchema = z.object({
  provider: providerEnum.optional().default('other'),
});

// Provider-scoped revoke: revoking the CLI token leaves other providers'
// tokens on the same machine alone.
export const revokeTokenQuerySchema = z.object({
  provider: providerEnum.optional(),
});
