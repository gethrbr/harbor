import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point of the test is to exercise the FILE the agent actually executes.
import { resolveMintProvider } from '../../hooks/_shared.mjs';
import { backendProviderEnum } from './helpers/backend-enum.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = join(HERE, '../../hooks/_http.mjs');

describe('self-heal mint provider: hook ⇄ backend enum', () => {
  const values = backendProviderEnum();

  it('found the backend enum at all (guards the scrape itself)', () => {
    expect(values.length).toBeGreaterThan(0);
    expect(values).toContain('claude_code');
    expect(values).toContain('codex');
    expect(values).toContain('cursor');
  });

  it.each([
    ['a Claude install', true, false, false, 'claude_code'],
    ['a Codex-only install', false, true, false, 'codex'],
    ['a Cursor-only install', false, false, true, 'cursor'],
    ['Claude + Codex: same precedence as readAuthHeader', true, true, false, 'claude_code'],
    ['Claude + Cursor', true, false, true, 'claude_code'],
    ['Codex + Cursor', false, true, true, 'codex'],
    ['all three', true, true, true, 'claude_code'],
    ['none readable', false, false, false, 'claude_code'],
  ])(
    '%s mints a provider the backend accepts',
    (_label, claude, codex, cursor, expected) => {
      // The fourth flag (Copilot) pinned false: left out, it reads this machine's
      // `~/.copilot/mcp-config.json`, and the table would depend on the laptop.
      const provider = resolveMintProvider(claude, codex, cursor, false);
      expect(provider).toBe(expected);
      expect(values).toContain(provider);
    }
  );

  // `'cli'` is not a provider the server accepts, so a heal that sends it is refused.
  it("never sends 'cli', a provider the server refuses", () => {
    expect(values).not.toContain('cli');
    for (const claude of [true, false]) {
      for (const codex of [true, false]) {
        for (const cursor of [true, false]) {
          expect(resolveMintProvider(claude, codex, cursor, false)).not.toBe('cli');
        }
      }
    }
  });

  // Catches a future edit that hardcodes a literal at the call site again
  // instead of going through `resolveMintProvider`. The heal has exactly one
  // mint call; any `provider:` literal in this file is that mistake.
  it('the hook has no hardcoded provider literal left in it', () => {
    const hook = readFileSync(HOOK_PATH, 'utf8');
    const literals = [...hook.matchAll(/provider:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(literals).toEqual([]);
  });
});
