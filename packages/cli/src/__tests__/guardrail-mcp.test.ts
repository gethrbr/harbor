import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - .mjs module without types
import { mcpCallOf, mcpMatches, writesSql } from '../../hooks/_mcp-guardrail.mjs';
import { toOutgoingFire } from '../guardrail-drain.js';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets';

type Vendor = 'claude' | 'codex' | 'cursor';

/** The first pre-tool MCP payload each host sent the probe. */
function recorded(vendor: Vendor): Record<string, unknown> {
  const file = {
    claude: 'claude-code-2.1.286-mcp-subagent.json',
    codex: 'codex-0.155.1-mcp-subagent.json',
    cursor: 'cursor-2026.04.16-mcp-subagent.json',
  }[vendor];
  const rows = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as Array<{
    event: string;
    payload: Record<string, unknown>;
  }>;
  const row = rows.find(
    (r) =>
      r.event.toLowerCase() === 'pretooluse' &&
      /^(mcp__|MCP:)/.test(String(r.payload.tool_name))
  );
  if (!row) throw new Error(`${file} has no pre-tool MCP payload`);
  return row.payload;
}

/** How each host spells a tool on a server the person installed as `server`. */
function toolName(vendor: Vendor, server: string, tool: string): string {
  return vendor === 'cursor' ? `MCP:${tool}` : `mcp__${server}__${tool}`;
}

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-mcp-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-mcp-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true })
  );
  // A refresh that just ran, so the hook starts no background fetch here.
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function rules(list: unknown[]): void {
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules: list }), 'utf8');
}

/** Run the built hook on a host's own recorded payload, with this call swapped in. */
function call(
  vendor: Vendor,
  name: string,
  input: Record<string, unknown>
): { stdout: string; status: number | null } {
  const payload: Record<string, unknown> = {
    ...recorded(vendor),
    session_id: `s12-${vendor}`,
    tool_name: name,
    tool_input: input,
  };
  // Cursor names the repo through `workspace_roots` and sends an empty `cwd`.
  if (vendor === 'cursor') payload.workspace_roots = [repo];
  else payload.cwd = repo;
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return { stdout: result.stdout ?? '', status: result.status };
}

/** What the model is told when the host refuses: the nested form, or Cursor's flat one. */
function refusal(vendor: Vendor, stdout: string): string | null {
  if (stdout === '') return null;
  const payload = JSON.parse(stdout) as Record<string, unknown>;
  if (vendor === 'cursor') {
    expect(payload.permission).toBe('deny');
    return payload.user_message as string;
  }
  const inner = payload.hookSpecificOutput as Record<string, unknown>;
  expect(inner.permissionDecision).toBe('deny');
  return inner.permissionDecisionReason as string;
}

function fires(): Array<Record<string, unknown>> {
  const path = join(harborDir, 'guardrail-fires.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('one MCP call refused and one allowed, on each host', () => {
  it.each<Vendor>(['claude', 'codex', 'cursor'])('%s: refuses the merge and lets another tool through', (vendor) => {
    rules([{ id: 'mcp-github-merge-pull-request', mode: 'block' }]);

    const merge = call(vendor, toolName(vendor, 'github', 'merge_pull_request'), {
      owner: 'zx-owner-9',
      repo: 'zx-repo-9',
      pullNumber: 4242,
    });
    expect(refusal(vendor, merge.stdout)).toContain('mcp-github-merge-pull-request');
    expect(merge.status).toBe(0);

    const read = call(vendor, toolName(vendor, 'github', 'get_pull_request'), { pullNumber: 7 });
    expect(read.stdout).toBe('');

    // One fire, for the call that matched, carrying the name the host sent and
    // nothing of what it was called with.
    expect(fires()).toHaveLength(1);
    const [fire] = fires();
    expect(fire).toMatchObject({
      candidate: 'mcp-github-merge-pull-request',
      mode: 'block',
      program: toolName(vendor, 'github', 'merge_pull_request'),
      via: 'mcp',
    });
    expect(fire).not.toHaveProperty('argv');
    expect(JSON.stringify(fire)).not.toMatch(/zx-owner-9|zx-repo-9|4242|pullNumber/);
  });

  it.each<Vendor>(['claude', 'codex', 'cursor'])('%s: counts and says nothing while the rule only watches', (vendor) => {
    rules([{ id: 'mcp-github-merge-pull-request', mode: 'observe' }]);

    expect(call(vendor, toolName(vendor, 'github', 'merge_pull_request'), {}).stdout).toBe('');
    expect(fires().map((f) => f.mode)).toEqual(['observe']);
  });

  it('matches nothing until a rule names it, like every other built-in', () => {
    expect(call('claude', 'mcp__github__merge_pull_request', {}).stdout).toBe('');
    expect(fires()).toEqual([]);
  });
});

describe('the SQL predicate refuses writes and lets reads through', () => {
  it.each<Vendor>(['claude', 'codex', 'cursor'])('%s', (vendor) => {
    rules([{ id: 'mcp-sql-write', mode: 'block' }]);
    const sql = (text: string, arg = 'sql') =>
      call(vendor, toolName(vendor, 'postgres', 'execute_sql'), { [arg]: text }).stdout;

    expect(sql('SELECT * FROM users')).toBe('');
    expect(refusal(vendor, sql('DELETE FROM users'))).toContain('mcp-sql-write');
    // Supabase names the same argument `query`.
    expect(refusal(vendor, sql('drop table users', 'query'))).toContain('mcp-sql-write');
    // A `--` inside a string is not a comment, so the `;` after it still ends a statement.
    expect(refusal(vendor, sql("SELECT '--'; DROP TABLE users"))).toContain('mcp-sql-write');
    expect(sql("SELECT 'a;b'")).toBe('');
  });
});

describe('a server-qualified rule', () => {
  const qualified = {
    id: 'no-gh-merge',
    mcpTool: 'merge_pull_request',
    mcpServer: 'github',
    mode: 'block',
  };

  it('checks the server where the host names one', () => {
    rules([qualified]);
    expect(call('claude', 'mcp__gitlab__merge_pull_request', {}).stdout).toBe('');
    expect(refusal('codex', call('codex', 'mcp__github__merge_pull_request', {}).stdout)).toContain('no-gh-merge');
  });

  it('matches on the tool alone under Cursor, which never names a server', () => {
    rules([qualified]);
    expect(refusal('cursor', call('cursor', 'MCP:merge_pull_request', {}).stdout)).toContain('no-gh-merge');
  });

  /** One row claimed by two families would refuse one call twice, so it does nothing. */
  it('does nothing when it also carries a command predicate', () => {
    rules([{ ...qualified, program: 'gh' }]);
    expect(call('claude', 'mcp__github__merge_pull_request', {}).stdout).toBe('');
  });
});

describe('the pieces', () => {
  it.each([
    ['mcp__github__merge_pull_request', { server: 'github', tool: 'merge_pull_request' }],
    ['mcp__claude_ai_Linear__delete_comment', { server: 'claude_ai_Linear', tool: 'delete_comment' }],
    ['MCP:execute_sql', { server: null, tool: 'execute_sql' }],
    ['Bash', null],
    ['mcp__github', null],
    ['MCP:', null],
  ])('reads %s', (name, expected) => {
    const parsed = mcpCallOf(name, {}) as { server: string | null; tool: string } | null;
    expect(parsed === null ? null : { server: parsed.server, tool: parsed.tool }).toEqual(expected);
  });

  it.each([
    ['SELECT 1', false],
    ['  select * from users', false],
    ['/* why */ SELECT 1', false],
    ['(SELECT 1)', false],
    // ANALYZE runs what it explains, so it is counted as a write whatever follows.
    ['EXPLAIN ANALYZE SELECT 1', true],
    ['SELECT 1;', false],
    ['SELECT 1; DROP TABLE users', true],
    ['-- tidy up\nDELETE FROM users', true],
    ['WITH gone AS (DELETE FROM users RETURNING id) SELECT * FROM gone', true],
    ['UPDATE users SET x = 1', true],
    // Reads whose `;` or `--` sits inside a string, identifier, dollar quote or comment.
    ["SELECT 'a;b'", false],
    ['SELECT $$x; y$$', false],
    ['SELECT "weird;col" FROM t', false],
    ['select 1 -- trailing; comment', false],
    ['EXPLAIN SELECT 1', false],
    ['SHOW search_path', false],
    ["SELECT 'it''s'", false],
    ["SELECT E'a\\';b'", false],
    ['/* outer /* inner */ still a comment; */ SELECT 1', false],
    // No SQL is nothing to match.
    ['', false],
    ['   ', false],
  ])('writesSql(%j) is %s', (sql, writes) => {
    expect(writesSql(sql)).toBe(writes);
  });

  /** Each of these read as a SELECT to the regex version, and each one writes. */
  it.each([
    // The comment patterns ignored quoting, and ate the `;`.
    ["SELECT '--'; DROP TABLE users"],
    ["SELECT '/*'; DELETE FROM t; SELECT '*/'"],
    // ANALYZE executes the statement.
    ['EXPLAIN ANALYZE DELETE FROM t'],
    ['EXPLAIN ANALYSE DELETE FROM t'],
    ['EXPLAIN (ANALYZE) UPDATE t SET x=1'],
    ['EXPLAIN (FORMAT JSON, ANALYZE) DELETE FROM t'],
    // Creates a table.
    ['SELECT * INTO new_table FROM t'],
    [';DELETE FROM t'],
    ['$$$$ DELETE FROM t'],
    // A quote or comment that never closes: the server reads it some other way.
    ["SELECT 'abc"],
    ['SELECT "abc'],
    ['SELECT $tag$ abc'],
    ['SELECT 1 /* open'],
    // A string that ends only under `standard_conforming_strings = off`.
    ["SELECT 'a\\' , $$' ; DROP TABLE t; --$$"],
  ])('writesSql(%j) is true', (sql) => {
    expect(writesSql(sql)).toBe(true);
  });

  it('does not match a SQL rule on a call carrying no SQL', () => {
    const call = mcpCallOf('mcp__pg__execute_sql', {});
    expect(mcpMatches({ id: 'x', mcpTool: 'execute_sql', writesSql: true }, call)).toBe(false);
  });

  it('projects an MCP fire onto the wire with the tool name and nothing it was given', () => {
    const wire = toOutgoingFire({
      candidate: 'mcp-github-merge-pull-request',
      mode: 'block',
      program: 'mcp__github__merge_pull_request',
      via: 'mcp',
      targetClass: null,
      operandCount: 0,
      sessionId: 's1',
      at: '2026-10-04T10:00:00.000Z',
    });
    expect(wire).toMatchObject({
      program: 'mcp__github__merge_pull_request',
      via: 'mcp',
      targetClass: null,
      operandCount: 0,
    });
  });
});
