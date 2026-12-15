import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { MINT_PROVIDER, type AgentId } from '../providers/detect.js';
import { backendProviderEnum } from './helpers/backend-enum.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const INIT_PATH = join(HERE, '../commands/init.ts');

const AGENTS = Object.keys(MINT_PROVIDER) as AgentId[];

describe('per-agent mint provider: CLI ⇄ backend enum', () => {
  const values = backendProviderEnum();

  it('found the backend enum at all (guards the scrape itself)', () => {
    expect(values.length).toBeGreaterThan(0);
    expect(values).toContain('claude_code');
    expect(values).toContain('codex');
    expect(values).toContain('cursor');
  });

  it('covers every agent the CLI can install', () => {
    // `Record<AgentId, string>` makes this a compile error too; asserted here
    // so the failure is a named test rather than only a red build.
    expect(AGENTS.sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot', 'cursor', 'gemini', 'opencode']);
  });

  it.each([
    ['claude' as const, 'claude_code'],
    ['codex' as const, 'codex'],
    ['cursor' as const, 'cursor'],
    ['copilot' as const, 'copilot'],
    ['gemini' as const, 'gemini_cli'],
    ['opencode' as const, 'opencode'],
    ['antigravity' as const, 'antigravity'],
  ])('%s mints as %s', (agent, expected) => {
    expect(MINT_PROVIDER[agent]).toBe(expected);
    expect(values).toContain(MINT_PROVIDER[agent]);
  });

  // Two agents sharing a provider is not a cosmetic duplicate: the dedupe keys on (userId, workspaceId, provider), so equal providers
  // collapse to one connection row and the second agent stops existing as far
  // as the backend is concerned.
  it('gives every agent a DISTINCT provider, so no two share a connection row', () => {
    const used = AGENTS.map((a) => MINT_PROVIDER[a]);
    expect(new Set(used).size).toBe(used.length);
  });

  // The shape of the original bug, stated as source: one mint call shared by
  // every agent. `init` must mint per agent, and the only way it can do that
  // is by indexing MINT_PROVIDER with the loop variable.
  it('`init` mints through MINT_PROVIDER rather than a literal or a default', () => {
    const source = readFileSync(INIT_PATH, 'utf8');
    expect(source).toContain('MINT_PROVIDER[agent]');
    const bareCalls = [
      ...source.matchAll(/mintMcpToken\(\s*[^)]*?\)/gs),
    ].filter((m) => !m[0].includes('MINT_PROVIDER'));
    expect(bareCalls.map((m) => m[0])).toEqual([]);
  });
});
