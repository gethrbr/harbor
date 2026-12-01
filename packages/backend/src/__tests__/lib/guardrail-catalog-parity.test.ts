import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { GUARDRAIL_CATALOG } from '@/lib/guardrails/catalog';

const HOOKS = resolve(__dirname, '../../../../cli/src/hooks');

/** The fields that decide what a built-in matches; `seen`, `why` and `remedy` are not among them. */
const MATCHER_FIELDS = [
  'id',
  'program',
  'argv',
  'flags',
  'anyFlags',
  'notFlags',
  'afterToken',
  'minPositional',
  'targetClass',
  'tool',
  'pathGlob',
  'notPathGlob',
  'mcpTool',
  'mcpServer',
  'writesSql',
] as const;

function cliBuiltIns(): Record<string, unknown>[] {
  const script = `
    const fields = ${JSON.stringify(MATCHER_FIELDS)};
    const pick = (c) => Object.fromEntries(fields.filter((f) => c[f] !== undefined).map((f) => [f, c[f]]));
    const cmd = await import(${JSON.stringify(join(HOOKS, '_guardrail.mjs'))});
    const file = await import(${JSON.stringify(join(HOOKS, '_file-guardrail.mjs'))});
    const mcp = await import(${JSON.stringify(join(HOOKS, '_mcp-guardrail.mjs'))});
    process.stdout.write(JSON.stringify([...cmd.CANDIDATES, ...file.FILE_CANDIDATES, ...mcp.MCP_CANDIDATES].map(pick)));
  `;
  // A scratch HOME, so loading the modules cannot read this machine's ~/.harbor.
  const home = mkdtempSync(join(tmpdir(), 'catalog-parity-'));
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    { env: { PATH: process.env.PATH ?? '', HOME: home }, encoding: 'utf8' }
  );
  return JSON.parse(out) as Record<string, unknown>[];
}

function serverMatchers(): Record<string, unknown>[] {
  return GUARDRAIL_CATALOG.map((entry) => {
    const matcher = entry.matcher as unknown as Record<string, unknown>;
    return Object.fromEntries(
      MATCHER_FIELDS.filter((f) => matcher[f] !== undefined).map((f) => [
        f,
        matcher[f],
      ])
    );
  });
}

describe('the guardrail catalog', () => {
  const cli = cliBuiltIns();

  it('offers every built-in the CLI ships, and nothing it does not', () => {
    expect(serverMatchers().map((m) => m.id)).toEqual(cli.map((m) => m.id));
  });

  it('carries the exact matcher the CLI compares against', () => {
    expect(serverMatchers()).toEqual(cli);
  });

  it('gives every entry a title that fits the column it becomes', () => {
    for (const entry of GUARDRAIL_CATALOG) {
      expect(entry.why.length).toBeGreaterThan(20);
      expect(entry.why.length).toBeLessThanOrEqual(200);
    }
  });
});
