/**
 * The MCP matcher a guardrail may be authored with.
 * The machine routes a rule by the predicate it carries, so this door has to keep
 * the three families apart exactly as `_guardrail-sync.mjs` does on the way down.
 */
import { createGuardrailSchema } from '@/lib/validations/guardrail.validation';

const body = (matcher: Record<string, unknown>) => ({
  title: 'No merges from an agent',
  origin: 'AUTHORED',
  matcher,
});

describe('an MCP matcher', () => {
  it('is accepted on the tool alone, or with a server and the SQL predicate', () => {
    expect(
      createGuardrailSchema.safeParse(
        body({ id: 'mcp-merge', mcpTool: 'merge_pull_request' })
      ).success
    ).toBe(true);
    expect(
      createGuardrailSchema.safeParse(
        body({
          id: 'mcp-sql',
          mcpTool: 'execute_sql',
          mcpServer: 'supabase',
          writesSql: true,
        })
      ).success
    ).toBe(true);
  });

  it('is refused when it also carries another family’s predicate', () => {
    for (const extra of [{ program: 'gh' }, { pathGlob: ['**/.env'] }]) {
      expect(
        createGuardrailSchema.safeParse(
          body({ id: 'two', mcpTool: 'merge_pull_request', ...extra })
        ).success
      ).toBe(false);
    }
  });

  it('refuses a name that could carry a pattern, and a predicate set to false', () => {
    expect(
      createGuardrailSchema.safeParse(body({ id: 'x', mcpTool: 'merge.*' }))
        .success
    ).toBe(false);
    expect(
      createGuardrailSchema.safeParse(
        body({ id: 'x', mcpTool: 'execute_sql', writesSql: false })
      ).success
    ).toBe(false);
  });
});

/**
 * Harbor Guard rule B: the approved-servers list, the fourth
 * family. Identities as `harbor scan` prints them.
 */
describe('an approved-MCP-servers matcher', () => {
  const approved = (mcpApproved: unknown) =>
    createGuardrailSchema.safeParse(
      body({ id: 'mcp-approved-servers', mcpApproved })
    ).success;

  it('is accepted with hosts and local commands, and empty', () => {
    expect(
      approved(['mcp.linear.app', 'npx @modelcontextprotocol/server-postgres'])
    ).toBe(true);
    expect(approved([])).toBe(true);
  });

  it('refuses a list past 200, an empty or over-long entry, and control characters', () => {
    expect(
      approved(Array.from({ length: 201 }, (_, i) => `h${i}.example.com`))
    ).toBe(false);
    expect(approved([''])).toBe(false);
    expect(approved([' leading-space'])).toBe(false);
    expect(approved(['x'.repeat(201)])).toBe(false);
    expect(approved(['a\nb'])).toBe(false);
  });

  it('is refused when it also carries another family’s predicate', () => {
    for (const extra of [
      { program: 'gh' },
      { pathGlob: ['**/.env'] },
      { mcpTool: 'merge_pull_request' },
    ]) {
      expect(
        createGuardrailSchema.safeParse(
          body({ id: 'two', mcpApproved: ['a.example.com'], ...extra })
        ).success
      ).toBe(false);
    }
  });
});
