// Review: `harbor update` asks whether any agent will run Harbor's hooks, and
// `doctor` whether any agent outside Claude holds Harbor's MCP server. Both read a hand-
// written list of three agents, so on a Copilot-only machine `update` re-ran `init` on every
// call and `doctor` said no server was registered. One table answers both now
// (`providers/registration.ts`), keyed by every `AgentId`.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-registration-'));
  // Both relocate their agent's whole config, and a developer may have either set.
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const HOOK_PATHS = {
  contextHookPath: '/h/.harbor/bin/session-context.mjs',
  reportHookPath: '/h/.harbor/bin/session-report.mjs',
  captureHookPath: '/h/.harbor/bin/session-capture.mjs',
  toolContextHookPath: '/h/.harbor/bin/session-toolcontext.mjs',
  compactHookPath: '/h/.harbor/bin/session-compact.mjs',
};

describe('which agents carry Harbor, from one table', () => {
  it('finds nothing on a machine no agent was wired on', async () => {
    const { anyHookRegistered, anyMcpServerRegistered } = await import('../providers/registration.js');
    expect(await anyHookRegistered(home)).toBe(false);
    expect(await anyMcpServerRegistered(home)).toBe(false);
  });

  it("finds a Copilot-only machine's hooks and its server", async () => {
    const copilot = await import('../providers/copilot.js');
    await copilot.installHooks(HOOK_PATHS, home);
    await copilot.installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'copilot-test', home });
    const { anyHookRegistered, anyMcpServerRegistered } = await import('../providers/registration.js');
    expect(await anyHookRegistered(home)).toBe(true);
    expect(await anyMcpServerRegistered(home, ['claude'])).toBe(true);
    // The control: leave Copilot out, and nothing else holds the server.
    expect(await anyMcpServerRegistered(home, ['claude', 'copilot'])).toBe(false);
  });
});
