import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderRevocations, revokeOnServer } from '../revoke.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-revoke-'));
  // No `auth.json`, so the only credential is the Claude key below.
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        harbor: {
          type: 'http',
          url: 'https://example.test/mcp',
          headers: { Authorization: 'Bearer mcp-key' },
        },
      },
    })
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/** The server's answer to `DELETE /mcp-proxy/setup/token`. */
function answering(data: Record<string, unknown>): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ success: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
}

describe('what uninstall says about a key Harbor did not cancel', () => {
  it.each([
    ['a key Harbor has no record of', 'untracked', 'no record'],
    ['an answer from a server too old to say why', undefined, 'did not say'],
  ])('does not call %s cancelled', async (_label, reason, why) => {
    const revocations = await revokeOnServer({
      home,
      fetchImpl: answering({ revoked: false, reason }),
    });

    expect(revocations).toEqual([
      expect.objectContaining({ credential: 'claude', outcome: 'kept' }),
    ]);
    const printed = renderRevocations(revocations).join('\n');
    expect(printed).not.toContain('no longer works');
    expect(printed).toContain('still works');
    expect(printed).toContain(why);
  });

  it.each([
    ['cancelled now', { revoked: true }, 'revoked'],
    ['cancelled before', { revoked: false, reason: 'already-revoked' }, 'already-gone'],
  ])('says a key %s no longer works', async (_label, data, outcome) => {
    const revocations = await revokeOnServer({ home, fetchImpl: answering(data) });

    expect(revocations).toEqual([expect.objectContaining({ outcome })]);
    expect(renderRevocations(revocations).join('\n')).toContain('no longer works');
  });
});
