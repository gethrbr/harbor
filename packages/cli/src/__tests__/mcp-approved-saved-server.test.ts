// The MCP server the person's own sign-in saved counts as Harbor's in the
// approved-servers rule, so a local app's MCP server is never cut off
// One a moved `HARBOR_HOME` names does not.
//
// Run in a real node: `HARBOR_HOME_IS_OWN` is fixed when `_shared.mjs` loads.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOUD_EDITION } from './_edition.js';

const APPROVED = fileURLToPath(new URL('../../hooks/_mcp-approved.mjs', import.meta.url));

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-mcp-saved-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function saveAuth(dir: string, mcpUrl: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      runnerToken: 't',
      workspaceId: 'ws_local',
      apiUrl: 'http://localhost:4100/v1',
      mcpUrl,
    })
  );
}

/** `approvalOf([], identity)` as the hook computes it, under `env`. */
function approval(identity: string, env: Record<string, string>): string {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === 'HARBOR_HOME' || key.endsWith('_MCP_URL')) continue;
    base[key] = value;
  }
  const script = `const { approvalOf } = await import(${JSON.stringify(APPROVED)}); process.stdout.write(approvalOf([], ${JSON.stringify(identity)}));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...base, HOME: home, ...env },
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error(run.stderr);
  return run.stdout;
}

describe("the saved sign-in's MCP server", () => {
  it('is Harbor when the own Harbor folder saved it', () => {
    saveAuth(join(home, '.harbor'), 'http://localhost:4100/mcp');
    expect(approval('localhost:4100', {})).toBe('harbor');
  });

  it.runIf(CLOUD_EDITION)('is not Harbor without a saved sign-in', () => {
    expect(approval('localhost:4100', {})).toBe('unapproved');
  });

  it.runIf(CLOUD_EDITION)('is not Harbor when a moved HARBOR_HOME names it', () => {
    const moved = join(home, 'repo', '.harbor');
    saveAuth(moved, 'http://localhost:4100/mcp');
    expect(approval('localhost:4100', { HARBOR_HOME: moved })).toBe('unapproved');
  });

  it.runIf(CLOUD_EDITION)('approves the hosted server only in that edition and leaves unrelated local servers unapproved', () => {
    saveAuth(join(home, '.harbor'), 'http://localhost:4100/mcp');
    expect(approval('mcp.gethrbr.com', {})).toBe('harbor');
    expect(approval('localhost:3001', {})).toBe('unapproved');
  });
});
