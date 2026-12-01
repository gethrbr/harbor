import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  elsewhere,
  harborUseByServer,
  otherHarborCheck,
  readClaudeMcpScopes,
  readOtherHarborCheck,
  splitHarborTool,
  type ClaudeMcpScopes,
} from '../other-harbor.js';
import type { PastCall } from '../transcripts.js';

const LOCAL = { apiUrl: 'http://localhost:4100/v1', mcpUrl: 'http://localhost:4100/mcp', webUrl: 'http://localhost:4100' };
const HOSTED = { apiUrl: 'https://api.example.dev/v1', mcpUrl: 'https://api.example.dev/mcp', webUrl: 'https://app.example.dev' };
const NO_SCOPES: ClaudeMcpScopes = { local: {}, project: {}, user: {} };

const mcp = (tool: string, at?: number): PastCall => ({
  kind: 'mcp',
  tool,
  session: 's',
  vendor: 'claude',
  ...(at === undefined ? {} : { at }),
});

describe('splitHarborTool', () => {
  it('splits a server name that itself holds underscores', () => {
    expect(splitHarborTool('mcp__claude_ai_harbor__harbor_record_learning')).toEqual({
      server: 'claude_ai_harbor',
      tool: 'harbor_record_learning',
    });
  });

  it("ignores another server's tools", () => {
    expect(splitHarborTool('mcp__github__merge_pull_request')).toBeNull();
  });
});

describe('elsewhere', () => {
  it('reports a claude.ai connector against a Harbor on this machine', () => {
    expect(elsewhere('claude_ai_harbor', NO_SCOPES, LOCAL)).toMatch(/claude\.ai account's "harbor" connector/);
  });

  it('leaves a claude.ai connector alone against a hosted Harbor, where it may be the same one', () => {
    expect(elsewhere('claude_ai_harbor', NO_SCOPES, HOSTED)).toBeNull();
  });

  it('reports a configured server whose URL is not this Harbor, naming the file', () => {
    const scopes = { ...NO_SCOPES, user: { 'harbor-prod': { url: 'https://api.example.dev/mcp', stdio: false } } };
    expect(elsewhere('harbor-prod', scopes, LOCAL)).toBe('"harbor-prod" (https://api.example.dev/mcp, from ~/.claude.json (user))');
  });

  it('lets the local scope decide over the user scope, as Claude Code does', () => {
    const scopes: ClaudeMcpScopes = {
      local: { harbor: { url: LOCAL.mcpUrl, stdio: false } },
      project: {},
      user: { harbor: { url: 'https://api.example.dev/mcp', stdio: false } },
    };
    expect(elsewhere('harbor', scopes, LOCAL)).toBeNull();
  });

  it('does not guess about a server it cannot place, such as a plugin install', () => {
    expect(elsewhere('plugin_harbor_harbor', NO_SCOPES, LOCAL)).toBeNull();
  });
});

describe('otherHarborCheck', () => {
  const now = new Date('2026-11-23T12:00:00Z');

  it('warns with the counts, the last call and the way out when saves went to a claude.ai connector', () => {
    const byServer = harborUseByServer([
      mcp('mcp__harbor__harbor_record_learning'),
      mcp('mcp__claude_ai_harbor__harbor_record_learning', Date.parse('2026-11-23T10:00:00Z')),
      mcp('mcp__claude_ai_harbor__harbor_save_how_to', Date.parse('2026-11-23T09:00:00Z')),
      mcp('mcp__claude_ai_harbor__harbor_get_knowledge'),
    ]);
    const check = otherHarborCheck(byServer, NO_SCOPES, LOCAL, 1, now);
    expect(check?.state).toBe('warn');
    expect(check?.detail).toContain('2 saves and 1 search went to');
    expect(check?.detail).toContain('2 hours ago');
    expect(check?.fix).toMatch(/claude\.ai/);
  });

  it('is ok, with a count, when every Harbor call went to this Harbor', () => {
    const byServer = harborUseByServer([mcp('mcp__harbor__harbor_record_learning'), mcp('mcp__harbor__harbor_get_knowledge')]);
    expect(otherHarborCheck(byServer, NO_SCOPES, LOCAL, 1, now)).toEqual({
      label: 'Other Harbor',
      state: 'ok',
      detail: '2 Harbor tool calls in the last 1 day, none to another Harbor',
    });
  });

  it('prints nothing when no Harbor tool was called at all', () => {
    expect(otherHarborCheck(new Map(), NO_SCOPES, LOCAL, 1, now)).toBeNull();
  });
});

describe('reading a machine', () => {
  let home: string;
  let repo: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-other-'));
    repo = await mkdtemp(join(tmpdir(), 'harbor-other-repo-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  it('reads all three Claude scopes for the folder', async () => {
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { harbor: { type: 'http', url: 'https://u.example/mcp' } },
        projects: { [repo]: { mcpServers: { harbor: { type: 'http', url: 'http://localhost:4100/mcp' } } } },
      })
    );
    await writeFile(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { 'harbor-dev': { command: 'node' } } }));
    expect(await readClaudeMcpScopes(home, repo)).toEqual({
      local: { harbor: { url: 'http://localhost:4100/mcp', stdio: false } },
      project: { 'harbor-dev': { url: null, stdio: true } },
      user: { harbor: { url: 'https://u.example/mcp', stdio: false } },
    });
  });

  it("finds the stray saves in a Claude transcript under the given home only", async () => {
    const dir = join(home, '.claude', 'projects', 'repo');
    await mkdir(dir, { recursive: true });
    const line = (id: string, name: string): string =>
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        sessionId: 's',
        message: { content: [{ type: 'tool_use', id, name, input: {} }] },
      });
    await writeFile(
      join(dir, 's.jsonl'),
      [
        line('t1', 'mcp__claude_ai_harbor__harbor_record_learning'),
        line('t2', 'mcp__harbor__harbor_record_learning'),
        line('t3', 'Bash'),
      ].join('\n') + '\n'
    );
    const prior = process.env['CLAUDE_CONFIG_DIR'];
    delete process.env['CLAUDE_CONFIG_DIR'];
    try {
      const check = await readOtherHarborCheck({ home, scopes: NO_SCOPES, endpoints: LOCAL, windowDays: 1 });
      expect(check?.state).toBe('warn');
      expect(check?.detail).toContain('1 save and 0 searches went to');
    } finally {
      if (prior !== undefined) process.env['CLAUDE_CONFIG_DIR'] = prior;
    }
  });
});
