/**
 * The MCP providers the CLI mints for (`MINT_PROVIDER` in `cli/src/providers/detect.ts`)
 * are accepted by the mint and resolve to the LOCAL profile. Pinned per provider, so a
 * new agent's key is neither refused at mint nor served the restricted profile.
 */
import { describe, expect, it } from '@jest/globals';

import { profileFor } from '@/lib/mcp/mcp-profile';
import {
  generateTokenSchema,
  revokeTokenQuerySchema,
} from '@/lib/validations/mcp-setup.validation';

const CLI_PROVIDERS = [
  'claude_code',
  'cursor',
  'codex',
  'copilot',
  'gemini_cli',
  'opencode',
  'antigravity',
];

describe('the MCP providers the CLI mints for', () => {
  it.each(CLI_PROVIDERS)('%s mints, revokes and reads as LOCAL', (provider) => {
    expect(generateTokenSchema.safeParse({ provider }).success).toBe(true);
    expect(revokeTokenQuerySchema.safeParse({ provider }).success).toBe(true);
    expect(profileFor(provider)).toBe('LOCAL');
  });

  it('refuses a provider no writer sends, and gives an unknown one the restricted profile', () => {
    expect(
      generateTokenSchema.safeParse({ provider: 'windsurf_next' }).success
    ).toBe(false);
    expect(profileFor('windsurf_next')).toBe('PUBLIC');
  });
});
