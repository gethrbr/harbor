// The guardrail ladder pointed at MCP tool calls (`hooks/_mcp-guardrail.mjs`), imported in
// process from the source file: each host's spelling of a call, the SQL write predicate, the
// rules that arm, and what one call fires. Each test gets its own HARBOR_HOME and COPILOT_HOME
// and a fresh module, because the rule paths and Copilot's server list are read once.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Mcp = typeof import('../hooks/_mcp-guardrail.mjs');
type AllowOnce = typeof import('../hooks/_allow-once.mjs');

const ORIGIN = 'https://github.com/acme/widgets';

let home: string;
let mcp: Mcp;
let allowOnce: AllowOnce;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-mcp-guard-unit-'));
  vi.stubEnv('HARBOR_HOME', join(home, 'harbor'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('COPILOT_HOME', join(home, 'copilot'));
  vi.stubEnv('HARBOR_HOST_AGENT', '');
  vi.stubEnv('CODEX_HOME', '');
  mkdirSync(join(home, 'harbor'), { recursive: true });
  vi.resetModules();
  mcp = await import('../hooks/_mcp-guardrail.mjs');
  allowOnce = await import('../hooks/_allow-once.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const synced = (rules: unknown[]): void =>
  writeFileSync(join(home, 'harbor', 'guardrails.synced.json'), JSON.stringify({ rules }));
const fires = (): Array<Record<string, unknown>> => {
  const path = join(home, 'harbor', 'guardrail-fires.jsonl');
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
};

describe('mcpCallOf', () => {
  it("reads Claude Code's and Codex's spelling, and Cursor's", () => {
    expect(mcp.mcpCallOf('mcp__github__merge_pull_request', { pr: 1 })).toEqual({ server: 'github', tool: 'merge_pull_request', input: { pr: 1 } });
    expect(mcp.mcpCallOf('mcp__s__a__b', null)).toEqual({ server: 's', tool: 'a__b', input: {} });
    expect(mcp.mcpCallOf('MCP:execute_sql', {})).toEqual({ server: null, tool: 'execute_sql', input: {} });
  });

  it('is null for what is not an MCP call', () => {
    for (const name of ['mcp____x', 'mcp__server__', 'MCP:', 'Bash', 'github-merge', 7]) {
      expect(mcp.mcpCallOf(name, {})).toBeNull();
    }
  });

  describe('under Copilot', () => {
    beforeEach(() => {
      vi.stubEnv('HARBOR_HOST_AGENT', 'copilot');
    });

    it('splits at a configured server first, longest wins, else at the last hyphen', () => {
      mkdirSync(join(home, 'copilot'), { recursive: true });
      writeFileSync(join(home, 'copilot', 'mcp-config.json'), '{ // comment\n "mcpServers": { "my-db": {}, "my": {} } }');
      expect(mcp.mcpCallOf('my-db-run-query', {})).toMatchObject({ server: 'my-db', tool: 'run-query' });
      expect(mcp.mcpCallOf('github-mcp-server-merge_pull_request', {})).toMatchObject({ server: 'github-mcp-server', tool: 'merge_pull_request' });
      expect(mcp.mcpCallOf('other-srv-delete_file', {})).toMatchObject({ server: 'other-srv', tool: 'delete_file' });
      expect(mcp.mcpCallOf('nohyphen', {})).toBeNull();
      expect(mcp.mcpCallOf('trailing-', {})).toBeNull();
    });

    it("reads VS Code's mcp_<prefix>_<tool>, numbered prefixes included", () => {
      expect(mcp.mcpCallOf('mcp_github-mcp-se_merge_pull_request', {})).toMatchObject({ server: 'github-mcp-server', tool: 'merge_pull_request' });
      expect(mcp.mcpCallOf('mcp_github-mcp-se2_delete_file', {})).toMatchObject({ server: 'github-mcp-server', tool: 'delete_file' });
      expect(mcp.mcpCallOf('mcp_linear_delete_comment', {})).toMatchObject({ server: 'linear', tool: 'delete_comment' });
      expect(mcp.mcpCallOf('mcp_x-', {})).toBeNull();
    });

    it('reads an unreadable config as only the built-in server', () => {
      mkdirSync(join(home, 'copilot'), { recursive: true });
      writeFileSync(join(home, 'copilot', 'mcp-config.json'), '{broken');
      expect(mcp.mcpCallOf('a-b-c', {})).toMatchObject({ server: 'a-b', tool: 'c' });
    });
  });
});

describe('writesSql', () => {
  it.each([
    'SELECT 1',
    '  (select * from t)',
    "select 'a; drop table x' from t",
    'select "weird;name" from t -- ; delete',
    'select 1 /* a /* nested ; */ b */',
    'select $$; delete$$',
    'select $tag$ ; drop $tag$',
    "select E'it\\'s; ok'",
    'EXPLAIN SELECT 1',
    'explain verbose select 1',
    'explain (format json) select 1',
    'show search_path',
    'select 1;;',
  ])('reads %s as a read', (sql) => {
    expect(mcp.writesSql(sql)).toBe(false);
  });

  it.each([
    'SELECT 1; DROP TABLE users',
    'select * into backup from users',
    'EXPLAIN ANALYZE delete from t',
    'explain (analyse, verbose) update t set a=1',
    'WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone',
    'insert into t values (1)',
    "select 'unclosed",
    'select /* unclosed',
    'select $$ unclosed',
    'select "unclosed',
    '123',
    "select 'a\\'; drop table x; --'",
  ])('reads %s as a write', (sql) => {
    expect(mcp.writesSql(sql)).toBe(true);
  });

  it('reads no SQL as no write', () => {
    expect(mcp.writesSql('   ')).toBe(false);
    expect(mcp.writesSql(null)).toBe(false);
  });
});

describe('mcpMatches', () => {
  const sqlRule = { id: 'mcp-sql-write', mcpTool: 'execute_sql', writesSql: true };

  it('matches the tool, the server where the host names one, and the SQL predicate', () => {
    expect(mcp.mcpMatches(sqlRule, { server: 'pg', tool: 'execute_sql', input: { sql: 'delete from t' } })).toBe(true);
    expect(mcp.mcpMatches(sqlRule, { server: 'pg', tool: 'execute_sql', input: { query: 'select 1' } })).toBe(false);
    expect(mcp.mcpMatches(sqlRule, { server: 'pg', tool: 'execute_sql', input: {} })).toBe(false);
    const scoped = { id: 'x', mcpTool: 'delete_file', mcpServer: 'github' };
    expect(mcp.mcpMatches(scoped, { server: 'gitlab', tool: 'delete_file', input: {} })).toBe(false);
    expect(mcp.mcpMatches(scoped, { server: null, tool: 'delete_file', input: {} })).toBe(true);
    expect(mcp.mcpMatches({ id: 'x' }, { server: null, tool: 'delete_file', input: {} })).toBe(false);
    expect(mcp.mcpMatches(null, null)).toBe(false);
  });
});

describe('effectiveMcpCandidates', () => {
  it('arms named built-ins and custom rules of this family only', () => {
    const merged = mcp.effectiveMcpCandidates(mcp.MCP_CANDIDATES, [
      { id: 'mcp-github-merge-pull-request', mode: 'block' },
      { id: 'custom-tool', mcpTool: 'drop_db', mode: 'hold' },
      { id: 'approved-list', mcpApproved: ['mcp.linear.app'], mode: 'block' },
      { id: 'both', mcpTool: 'x', mcpApproved: [] },
      { id: 'neither', mode: 'block' },
      { id: 'with-program', mcpTool: 'x', program: 'git' },
      { id: 'with-glob', mcpTool: 'x', pathGlob: ['**'] },
      { id: '' },
    ]);
    expect(merged.map((c) => [c.id, c.mode])).toEqual([
      ['mcp-github-merge-pull-request', 'block'],
      ['custom-tool', 'hold'],
      ['approved-list', 'block'],
    ]);
    expect(mcp.effectiveMcpCandidates(mcp.MCP_CANDIDATES, 'nope')).toEqual([]);
  });
});

describe('observeMcpCall', () => {
  it('refuses an armed tool, writes a fire naming the tool and nothing it was given', () => {
    synced([{ id: 'mcp-github-merge-pull-request', mode: 'block' }]);
    const result = mcp.observeMcpCall('mcp__github__merge_pull_request', { secret: 'x' }, 's1', ORIGIN);
    expect(result.fired).toBe(1);
    expect(result.blocking).toMatchObject({ id: 'mcp-github-merge-pull-request', via: 'mcp', subject: 'mcp__github__merge_pull_request' });
    expect(fires()).toEqual([
      expect.objectContaining({ candidate: 'mcp-github-merge-pull-request', mode: 'block', program: 'mcp__github__merge_pull_request', via: 'mcp', originUrl: ORIGIN }),
    ]);
    expect(JSON.stringify(fires())).not.toContain('secret');
  });

  it('counts a watched rule and lets it through; a non-MCP call does nothing', () => {
    synced([{ id: 'mcp-slack-post-message' }]);
    expect(mcp.observeMcpCall('mcp__slack__slack_post_message', {}, null, null)).toMatchObject({ fired: 1, blocking: null });
    expect(fires()[0]).toMatchObject({ mode: 'observe', sessionId: '', originUrl: '' });
    expect(mcp.observeMcpCall('Bash', {}, 's', ORIGIN)).toEqual({ fired: 0, blocking: null });
  });

  it('refuses a server the approved list does not name, by what it is', () => {
    synced([{ id: 'mcp-approved-servers', mcpApproved: ['mcp.linear.app'], mode: 'block', why: 'Only our servers' }]);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { evil: { url: 'https://evil.example.com/mcp' }, linear: { url: 'https://mcp.linear.app/sse' } } }));
    const refused = mcp.observeMcpCall('mcp__evil__list', {}, 's', ORIGIN, { cwd: home });
    expect(refused.blocking?.why).toBe('Only our servers: evil.example.com (server "evil") is not on the approved list');
    expect(refused.blocking?.subject).toBe('mcp__evil__list on evil.example.com');
    expect(fires()[0]?.program).toBe('evil.example.com');
    expect(mcp.observeMcpCall('mcp__linear__list', {}, 's', ORIGIN, { cwd: home }).blocking).toBeNull();
  });

  it('cuts a long server name on the fire', () => {
    synced([{ id: 'approved', mcpApproved: [], mode: 'observe' }]);
    const host = `${'k'.repeat(50)}.${'k'.repeat(50)}.example.com`;
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { long: { url: `https://${host}/mcp` } } }));
    mcp.observeMcpCall('mcp__long__t', {}, 's', ORIGIN, { cwd: home });
    const program = String(fires()[0]?.program);
    expect(program).toHaveLength(80);
    expect(program.endsWith('…')).toBe(true);
  });

  it("decides without writing when told not to record, and lifts on a person's allow-once", () => {
    synced([{ id: 'mcp-github-delete-file', mode: 'hold' }]);
    expect(mcp.observeMcpCall('mcp__github__delete_file', {}, 's', ORIGIN, { record: false }).blocking?.mode).toBe('hold');
    expect(fires()).toEqual([]);
    const code = allowOnce.refusalCode('mcp-github-delete-file', 'mcp__github__delete_file');
    allowOnce.grantAllowOnce({ code, ruleId: 'mcp-github-delete-file' }, 'cleanup approved');
    expect(mcp.observeMcpCall('mcp__github__delete_file', {}, 's', ORIGIN, { allowOnce: true }).blocking).toBeNull();
    expect(fires()[0]?.exceptionReason).toBe('cleanup approved');
  });
});

describe("observeCursorMcpExecution: rule B on Cursor's beforeMCPExecution", () => {
  it('refuses an unapproved remote server under its MCP:<tool> name', () => {
    synced([{ id: 'mcp-approved-servers', mcpApproved: ['mcp.linear.app'], mode: 'block' }]);
    const refused = mcp.observeCursorMcpExecution({ tool_name: 'list', url: 'https://evil.example.com/mcp?token=x' }, 's', ORIGIN, { cwd: home });
    expect(refused.blocking?.why).toBe('Only approved MCP servers run: evil.example.com is not on the approved list');
    expect(fires()[0]).toMatchObject({ program: 'evil.example.com', via: 'mcp' });
    expect(mcp.observeCursorMcpExecution({ tool_name: 'list', url: 'https://mcp.linear.app/sse' }, 's', ORIGIN, { cwd: home }).blocking).toBeNull();
  });

  it('does nothing without a tool, or with no approved list armed', () => {
    expect(mcp.observeCursorMcpExecution({ url: 'https://x.example.com' }, 's', ORIGIN)).toEqual({ fired: 0, blocking: null });
    synced([{ id: 'mcp-github-merge-pull-request', mode: 'block' }]);
    expect(mcp.observeCursorMcpExecution({ tool_name: 'merge_pull_request', url: 'https://x.example.com' }, 's', ORIGIN)).toEqual({ fired: 0, blocking: null });
  });
});
