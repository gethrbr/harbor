import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  mergeMcpServer,
  readInstalledToken,
  tomlString,
} from '../providers/codex.js';

type SharedModule = {
  readAuthHeader: () => string | null;
  resolveMintProvider: (hasClaude?: boolean, hasCodex?: boolean) => string;
  setCodexAuthorization: (content: string, headerValue: string) => string | null;
  postJson: (
    url: string,
    authHeader: string,
    body: unknown
  ) => Promise<{ status: number; body: unknown } | null>;
  lockPathFor: (targetPath: string) => string;
  CODEX_CONFIG_PATH: string;
};

const MCP_URL = 'http://localhost:8101/mcp';
const API_URL = 'http://localhost:8100/v1';
const WORKSPACE_ID = 'ws_123';

/**
 * A real user's `config.toml`, hostile on purpose. The
 * `tools.*` table is the one that matters: it sits under OUR key prefix and its
 * contents are the USER's, and a table-level rewrite deletes it.
 */
const FOREIGN = `# My Codex config. Do not delete this comment.
model = "gpt-5-codex"

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"

[mcp_servers.linear.http_headers]
Authorization = "Bearer someone-elses-token"

[mcp_servers.harbor.tools.harbor_record_learning]
approval_mode = "approve"

[projects."/Users/u/code/thing"]
trust_level = "trusted"
`;

let home: string;
let shared: SharedModule;

const claudeSettingsPath = (): string => join(home, '.claude', 'settings.json');
const codexConfigPath = (): string => join(home, '.codex', 'config.toml');

async function writeClaudeSettings(token: string): Promise<void> {
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(
    claudeSettingsPath(),
    `${JSON.stringify(
      {
        mcpServers: {
          harbor: {
            type: 'http',
            url: MCP_URL,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
        // A foreign key, so "we replaced the file" fails loudly.
        statusLine: { type: 'command', command: 'mystatus' },
      },
      null,
      2
    )}\n`
  );
}

async function writeCodexConfig(token: string): Promise<void> {
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(codexConfigPath(), mergeMcpServer(FOREIGN, MCP_URL, token));
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-heal-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('CODEX_HOME', '');
  vi.resetModules();
  // @ts-expect-error: a plain `.mjs` with no types.
  shared = (await import('../../hooks/_shared.mjs')) as SharedModule;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe('readAuthHeader: the read order every other decision follows', () => {
  it('prefers Claude when BOTH agents are configured', async () => {
    await writeClaudeSettings('claude-jwt');
    await writeCodexConfig('codex-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
  });

  it('reads Codex when it is the only agent configured', async () => {
    await writeCodexConfig('codex-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer codex-jwt');
  });

  it('reads Claude when it is the only agent configured', async () => {
    await writeClaudeSettings('claude-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
  });

  it('falls through to Codex when Claude has an entry but no bearer', async () => {
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(
      claudeSettingsPath(),
      `${JSON.stringify({ mcpServers: { harbor: { url: MCP_URL, headers: {} } } })}\n`
    );
    await writeCodexConfig('codex-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer codex-jwt');
  });

  it('is null when neither is configured: the hook then no-ops', () => {
    expect(shared.readAuthHeader()).toBeNull();
  });

  // Not cosmetic: `readCodexAuthHeader` must never return a NEIGHBOURING
  // server's bearer. `[mcp_servers.linear.http_headers]` sits above ours in the
  // fixture, so a scan that does not reset on every header sends another server's
  // token to our backend.
  it('never reads a neighbouring MCP server’s Authorization as ours', async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(codexConfigPath(), FOREIGN);
    expect(shared.readAuthHeader()).toBeNull();
  });

  it('the mint provider names the agent the bearer was read from', async () => {
    await writeClaudeSettings('claude-jwt');
    await writeCodexConfig('codex-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer claude-jwt');
    expect(shared.resolveMintProvider()).toBe('claude_code');

    await rm(join(home, '.claude'), { recursive: true, force: true });
    expect(shared.readAuthHeader()).toBe('Bearer codex-jwt');
    expect(shared.resolveMintProvider()).toBe('codex');
  });
});

describe('setCodexAuthorization: hook ⇄ CLI writer, byte-identical', () => {
  it('produces exactly what `mergeMcpServer` would have written', () => {
    const installed = mergeMcpServer(FOREIGN, MCP_URL, 'old-jwt');
    expect(shared.setCodexAuthorization(installed, 'Bearer new-jwt')).toBe(
      mergeMcpServer(installed, MCP_URL, 'Bearer new-jwt')
    );
  });

  it('changes exactly one line and leaves every foreign byte alone', () => {
    const installed = mergeMcpServer(FOREIGN, MCP_URL, 'old-jwt');
    const healed = shared.setCodexAuthorization(installed, 'Bearer new-jwt');
    expect(healed).not.toBeNull();
    const before = installed.split('\n');
    const after = (healed as string).split('\n');
    expect(after).toHaveLength(before.length);
    const changed = before
      .map((line, i) => (line === after[i] ? null : i))
      .filter((i): i is number => i !== null);
    expect(changed).toHaveLength(1);
    expect(healed).toContain('[mcp_servers.harbor.tools.harbor_record_learning]');
    expect(healed).toContain('approval_mode = "approve"');
    expect(healed).toContain('# My Codex config. Do not delete this comment.');
    expect(healed).toContain('Authorization = "Bearer someone-elses-token"');
  });

  it('round-trips through the CLI reader, including TOML metacharacters', () => {
    const nasty = 'Bearer a"b\\c';
    const installed = mergeMcpServer(FOREIGN, MCP_URL, 'old-jwt');
    const healed = shared.setCodexAuthorization(installed, nasty) as string;
    expect(healed).toContain(`Authorization = ${tomlString(nasty)}`);
    expect(readInstalledToken(healed)).toBe('a"b\\c');
  });

  // The same rule the Claude persist has always had: only ever REPLACE an entry
  // we can already see. Creating one would mean guessing the MCP URL from a
  // hook, and a wrong URL is worse than no entry.
  it('returns null rather than creating our table', () => {
    expect(shared.setCodexAuthorization(FOREIGN, 'Bearer new-jwt')).toBeNull();
    expect(shared.setCodexAuthorization('', 'Bearer new-jwt')).toBeNull();
  });

  it('never walks out of our table into a neighbour’s', () => {
    const orphaned = `[mcp_servers.harbor.http_headers]
X-Trace = "on"

[mcp_servers.other.http_headers]
Authorization = "Bearer theirs"
`;
    expect(shared.setCodexAuthorization(orphaned, 'Bearer new-jwt')).toBeNull();
  });

  it('leaves a neighbouring server’s bearer alone when ours is present', () => {
    const installed = `${mergeMcpServer(FOREIGN, MCP_URL, 'old-jwt')}
[mcp_servers.other.http_headers]
Authorization = "Bearer theirs"
`;
    const healed = shared.setCodexAuthorization(installed, 'Bearer new-jwt') as string;
    expect(healed).toContain('Authorization = "Bearer theirs"');
    expect(healed).toContain('Authorization = "Bearer someone-elses-token"');
    expect(healed.match(/Bearer new-jwt/g)).toHaveLength(1);
  });
  it('never writes the live token INSIDE a documented example', () => {
    const documented = `model = "o3"

[some_tool]
prompt = """
Example config:
[mcp_servers.harbor.http_headers]
Authorization = "Bearer EXAMPLE-IN-DOCS"
"""

${mergeMcpServer(FOREIGN, MCP_URL, 'old-jwt')}`;
    const healed = shared.setCodexAuthorization(documented, 'Bearer LIVE-SECRET') as string;
    expect(healed).not.toBeNull();

    expect(healed).toContain('Authorization = "Bearer EXAMPLE-IN-DOCS"');
    // ...and the live secret appears exactly once, outside the string.
    expect(healed.match(/Bearer LIVE-SECRET/g)).toHaveLength(1);
    const prose = healed.split('"""')[1] ?? '';
    expect(prose).not.toContain('LIVE-SECRET');

    expect(healed).toBe(mergeMcpServer(documented, MCP_URL, 'Bearer LIVE-SECRET'));
  });
});


describe('the heal persists into the config it read', () => {
  interface MintCall {
    readonly url: string;
    readonly provider: unknown;
  }

  /**
   * 401 → rotate → mint → replay, the real sequence, with only the network
   * faked. Returns the mint calls so the test can assert the provider matches
   * the file that was read.
   */
  function stubHealNetwork(newToken: string): MintCall[] {
    const mints: MintCall[] = [];
    let first = true;
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      if (url.endsWith('/auth/runner-token/refresh')) {
        return { status: 200, json: async () => ({ token: 'rotated-runner' }) };
      }
      if (url.endsWith('/context/setup/token')) {
        mints.push({ url, provider: body['provider'] });
        return { status: 201, json: async () => ({ data: { token: newToken } }) };
      }
      if (first) {
        first = false;
        return { status: 401, json: async () => ({}) };
      }
      return { status: 200, json: async () => ({ served: true }) };
    });
    return mints;
  }

  async function writeAuthBlob(): Promise<void> {
    await mkdir(join(home, '.harbor'), { recursive: true });
    await writeFile(
      join(home, '.harbor', 'auth.json'),
      `${JSON.stringify({
        runnerToken: 'runner-jwt',
        workspaceId: WORKSPACE_ID,
        workspaceName: 'acme',
        apiUrl: API_URL,
      })}\n`
    );
  }

  it('a Codex-only machine keeps the healed bearer: the seam this closes', async () => {
    await writeCodexConfig('revoked-jwt');
    await writeAuthBlob();
    const mints = stubHealNetwork('healed-jwt');

    const result = await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    expect(result?.status).toBe(200);
    expect(mints).toHaveLength(1);
    expect(mints[0]?.provider).toBe('codex');
    // And the point of the whole item: it is on disk for the NEXT prompt.
    const onDisk = await readFile(codexConfigPath(), 'utf8');
    expect(readInstalledToken(onDisk)).toBe('healed-jwt');
    expect(shared.readAuthHeader()).toBe('Bearer healed-jwt');
    // Foreign content survived a write done by a hook, not by the CLI.
    expect(onDisk).toContain('approval_mode = "approve"');
    expect(onDisk).toContain('Authorization = "Bearer someone-elses-token"');
  });

  it('the rotated runner token is persisted too', async () => {
    await writeCodexConfig('revoked-jwt');
    await writeAuthBlob();
    stubHealNetwork('healed-jwt');

    await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    const auth = JSON.parse(await readFile(join(home, '.harbor', 'auth.json'), 'utf8')) as {
      runnerToken: string;
      workspaceName: string;
    };
    expect(auth.runnerToken).toBe('rotated-runner');
    expect(auth.workspaceName).toBe('acme'); // field-by-field, not a rewrite
  });

  it('a two-agent machine heals CLAUDE and leaves Codex untouched', async () => {
    await writeClaudeSettings('revoked-jwt');
    await writeCodexConfig('codex-jwt');
    await writeAuthBlob();
    const mints = stubHealNetwork('healed-jwt');

    await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    expect(mints[0]?.provider).toBe('claude_code');
    const settings = JSON.parse(await readFile(claudeSettingsPath(), 'utf8')) as {
      mcpServers: { harbor: { headers: { Authorization: string }; url: string } };
      statusLine: unknown;
    };
    expect(settings.mcpServers.harbor.headers.Authorization).toBe('Bearer healed-jwt');
    expect(settings.mcpServers.harbor.url).toBe(MCP_URL);
    expect(settings.statusLine).toEqual({ type: 'command', command: 'mystatus' });
    // Writing into a file we did not read would heal an agent that never 401'd
    // and leave the one that did still broken.
    expect(readInstalledToken(await readFile(codexConfigPath(), 'utf8'))).toBe('codex-jwt');
  });

  it('heals at most once per process, even across two 401s', async () => {
    await writeCodexConfig('revoked-jwt');
    await writeAuthBlob();
    const mints = stubHealNetwork('healed-jwt');

    await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});
    await shared.postJson(`${API_URL}/context/session-report`, 'Bearer revoked-jwt', {});

    expect(mints).toHaveLength(1);
  });

  it('a mint the backend rejects changes nothing on disk', async () => {
    await writeCodexConfig('revoked-jwt');
    await writeAuthBlob();
    const before = await readFile(codexConfigPath(), 'utf8');
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/auth/runner-token/refresh')) {
        return { status: 200, json: async () => ({ token: 'rotated-runner' }) };
      }
      if (url.endsWith('/context/setup/token')) {
        return { status: 400, json: async () => ({ message: 'Validation failed' }) };
      }
      return { status: 401, json: async () => ({}) };
    });

    const result = await shared.postJson(`${API_URL}/context/session-bundle`, 'Bearer revoked-jwt', {});

    expect(result?.status).toBe(401); // the caller sees the original failure
    expect(await readFile(codexConfigPath(), 'utf8')).toBe(before);
  });
});

describe('lockPathFor: hook ⇄ CLI', () => {
  it('agrees on every file both processes write', async () => {
    const { lockPathFor } = await import('../lock.js');
    for (const target of [
      claudeSettingsPath(),
      codexConfigPath(),
      join(home, '.harbor', 'auth.json'),
      '/some/other/path with spaces/config.toml',
    ]) {
      expect(shared.lockPathFor(target)).toBe(lockPathFor(target));
    }
  });
});
