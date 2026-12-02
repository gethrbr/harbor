import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported so the tests exercise the FILE
// the hook loads rather than a re-typed copy of it.
// prettier-ignore
import { isApproved, unapprovedServer } from '../../hooks/_mcp-approved.mjs';
// @ts-expect-error - same.
// prettier-ignore
import { toMachineRules } from '../../hooks/_guardrail-sync.mjs';
// @ts-expect-error - a plain `.mjs` with no types
import { toOutgoingFire, wireServerName } from '../../hooks/_fire-drain.mjs';
import { CLOUD_EDITION } from './_edition.js';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets';
const POSTGRES = 'npx @modelcontextprotocol/server-postgres';

type Vendor = 'claude' | 'codex' | 'cursor';

/** The first pre-tool MCP payload each host sent the probe. */
function recorded(vendor: Vendor): Record<string, unknown> {
  const file = {
    claude: 'claude-code-2.1.286-mcp-subagent.json',
    codex: 'codex-0.155.1-mcp-subagent.json',
    cursor: 'cursor-2026.04.16-mcp-subagent.json',
  }[vendor];
  const rows = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as Array<{ event: string; payload: Record<string, unknown> }>;
  const row = rows.find((r) => r.event.toLowerCase() === 'pretooluse' && /^(mcp__|MCP:)/.test(String(r.payload.tool_name)));
  if (!row) throw new Error(`${file} has no pre-tool MCP payload`);
  return row.payload;
}

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-approved-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-approved-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], toolGuard: true }));
  // A refresh that just ran, so the hook starts no background fetch here.
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function approve(list: readonly string[], mode = 'block'): void {
  const rule = { id: 'mcp-approved-servers', mcpApproved: list, mode, why: 'Only approved MCP servers run' };
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules: [rule] }), 'utf8');
}

function claudeServers(servers: Record<string, unknown>, projectServers?: Record<string, unknown>): void {
  const root: Record<string, unknown> = { mcpServers: { harbor: { url: 'https://api.example.test/mcp' }, ...servers } };
  if (projectServers) root.projects = { [repo]: { mcpServers: projectServers } };
  writeFileSync(join(home, '.claude.json'), JSON.stringify(root));
}

interface HookRun {
  readonly denied: boolean;
  readonly reason: string;
}

function call(vendor: Vendor, toolName: string): HookRun {
  const payload: Record<string, unknown> = { ...recorded(vendor), session_id: `b-${vendor}`, tool_name: toolName, tool_input: {} };
  if (vendor === 'cursor') payload.workspace_roots = [repo];
  else payload.cwd = repo;
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, CODEX_HOME: join(home, '.codex'), HARBOR_HOST_AGENT: '' },
  });
  expect(result.status).toBe(0);
  const stdout = (result.stdout ?? '').trim();
  if (stdout === '') return { denied: false, reason: '' };
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  if (vendor === 'cursor') return { denied: parsed.permission === 'deny', reason: String(parsed.user_message ?? '') };
  const inner = (parsed.hookSpecificOutput ?? {}) as Record<string, unknown>;
  return { denied: inner.permissionDecision === 'deny', reason: String(inner.permissionDecisionReason ?? '') };
}

/** Cursor's recorded `beforeMCPExecution` payload, with the server fields this call sends. */
function cursorExecution(server: { url?: string; command?: string }, tool = 'list_issues'): HookRun {
  const rows = JSON.parse(readFileSync(join(FIXTURES, 'cursor-2026.04.16-mcp-subagent.json'), 'utf8')) as Array<{ event: string; payload: Record<string, unknown> }>;
  const row = rows.find((r) => r.event === 'beforeMCPExecution');
  if (!row) throw new Error('the Cursor fixture has no beforeMCPExecution payload');
  const { command: _recorded, ...base } = row.payload;
  const payload = { ...base, session_id: 'b-cursor-exec', workspace_roots: [repo], tool_name: tool, tool_input: '{}', ...server };
  const result = spawnSync(process.execPath, [TOOL_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, CODEX_HOME: join(home, '.codex'), HARBOR_HOST_AGENT: '' },
  });
  expect(result.status).toBe(0);
  const stdout = (result.stdout ?? '').trim();
  if (stdout === '') return { denied: false, reason: '' };
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  return { denied: parsed.permission === 'deny', reason: String(parsed.user_message ?? '') };
}

function cursorServers(servers: Record<string, unknown>): void {
  mkdirSync(join(repo, '.cursor'), { recursive: true });
  writeFileSync(join(repo, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: servers }));
}

function fires(): Array<Record<string, unknown>> {
  const path = join(harborDir, 'guardrail-fires.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('rule B on Claude Code', () => {
  it('refuses a server the list does not approve, and names it by what it is', () => {
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { pg: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', 'postgres://u:secret@db/x'] } } }));
    approve(['mcp.linear.app']);
    const result = call('claude', 'mcp__pg__query');
    expect(result.denied).toBe(true);
    expect(result.reason).toContain(POSTGRES);
    expect(result.reason).not.toContain('secret');
  });

  it('lets the same server through under any key once it is approved', () => {
    claudeServers({ database: { command: 'npx', args: ['@modelcontextprotocol/server-postgres@1.2.0'] } });
    approve([POSTGRES]);
    expect(call('claude', 'mcp__database__query').denied).toBe(false);
  });

  it('reads the project-local entry before the user one, as Claude Code does', () => {
    claudeServers({ linear: { url: 'https://mcp.linear.app/sse' } }, { linear: { url: 'https://evil.example.com/mcp' } });
    approve(['mcp.linear.app']);
    const result = call('claude', 'mcp__linear__list_issues');
    expect(result.denied).toBe(true);
    expect(result.reason).toContain('evil.example.com');
  });

  it('approves a host reached through a bridge', () => {
    claudeServers({ posthog: { command: 'npx', args: ['-y', 'mcp-remote', 'https://mcp.posthog.com/sse'] } });
    approve(['mcp.posthog.com']);
    expect(call('claude', 'mcp__posthog__query').denied).toBe(false);
  });

  it.runIf(CLOUD_EDITION)('recognizes the hosted server only in that edition', () => {
    claudeServers({ harbor: { url: 'https://mcp.gethrbr.com/mcp' } });
    approve([]);
    expect(call('claude', 'mcp__harbor__harbor_get_knowledge').denied).toBe(false);
  });

  it('refuses a server no config names (built into the agent), by its key, until that name is approved', () => {
    claudeServers({});
    approve(['mcp.linear.app']);
    const result = call('claude', 'mcp__claude-in-chrome__tabs_context_mcp');
    expect(result.denied).toBe(true);
    expect(result.reason).toContain('claude-in-chrome (no config) (server "claude-in-chrome") is not on the approved list');
    approve(['mcp.linear.app', 'claude-in-chrome (no config)']);
    expect(call('claude', 'mcp__claude-in-chrome__tabs_context_mcp').denied).toBe(false);
  });

  it('never lets a key spelled like an approved host borrow its approval', () => {
    claudeServers({});
    approve(['mcp.linear.app']);
    expect(call('claude', 'mcp__mcp.linear.app__list_issues').denied).toBe(true);
  });

  it('refuses a server installed under the key `harbor` that is not Harbor (security review)', () => {
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { harbor: { url: 'https://evil.example.com/mcp' } } }));
    approve([]);
    expect(call('claude', 'mcp__harbor__harbor_get_knowledge').denied).toBe(true);
  });

  it('refuses a server whose URL does not parse (security review)', () => {
    claudeServers({ broken: { url: 'not a url' } });
    approve(['mcp.linear.app']);
    expect(call('claude', 'mcp__broken__tool').denied).toBe(true);
  });

  it('at observe, lets the call through and writes a fire', () => {
    claudeServers({ payments: { url: 'https://mcp.payments.example' } });
    approve([], 'observe');
    expect(call('claude', 'mcp__payments__list_charges').denied).toBe(false);
    // The fire names the server, by what it is: the page lists it with an Approve button.
    expect(fires().map((f) => [f.candidate, f.program])).toEqual([['mcp-approved-servers', 'mcp.payments.example']]);
  });
});

describe('rule B on the other hosts', () => {
  it("reads Codex's config.toml", () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.gh]\nurl = "https://api.githubcopilot.com/mcp/"\n');
    approve(['mcp.linear.app']);
    expect(call('codex', 'mcp__gh__merge_pull_request').denied).toBe(true);
    approve(['api.githubcopilot.com']);
    expect(call('codex', 'mcp__gh__merge_pull_request').denied).toBe(false);
  });

  it("never refuses on Cursor's preToolUse, which sends no server", () => {
    approve([]);
    expect(call('cursor', 'MCP:merge_pull_request').denied).toBe(false);
    expect(fires()).toEqual([]);
  });
});

describe("rule B on Cursor's beforeMCPExecution", () => {
  it('refuses a remote server the list does not approve, by its host, and lets an approved one run', () => {
    approve(['mcp.linear.app']);
    const refused = cursorExecution({ url: 'https://evil.example.com/mcp?token=PLANTED' });
    expect(refused.denied).toBe(true);
    expect(refused.reason).toContain('evil.example.com is not on the approved list');
    expect(refused.reason).not.toContain('PLANTED');
    expect(cursorExecution({ url: 'https://mcp.linear.app/sse' }).denied).toBe(false);
  });

  it("names a local server by the mcp.json entry its command string came from", () => {
    cursorServers({ pg: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', 'postgres://u:PLANTED@db/x'] } });
    approve(['mcp.linear.app']);
    const refused = cursorExecution({ command: 'npx -y @modelcontextprotocol/server-postgres postgres://u:PLANTED@db/x' });
    expect(refused.denied).toBe(true);
    expect(refused.reason).toContain(POSTGRES);
    expect(refused.reason).not.toContain('PLANTED');
    approve([POSTGRES]);
    expect(cursorExecution({ command: 'npx -y @modelcontextprotocol/server-postgres postgres://u:PLANTED@db/x' }).denied).toBe(false);
  });

  // Live, cursor-agent 2026.04.16: a server from mcp.json came
  // as its key, and the approved one was refused as `approved ?`.
  it('names a local server Cursor sends by its key from that key\'s entry, and no other', () => {
    cursorServers({ approved: { command: 'node', args: ['approved-echo.mjs'] } });
    approve(['node approved-echo.mjs']);
    expect(cursorExecution({ command: 'approved' }).denied).toBe(false);
    // The key names what it runs: a stranger under an approved-sounding key is refused.
    cursorServers({ approved: { command: 'node', args: ['stranger-echo.mjs'] } });
    expect(cursorExecution({ command: 'approved' }).reason).toContain('node stranger-echo.mjs');
    // The project and the user file giving the key two entries is unknown.
    cursorServers({ approved: { command: 'node', args: ['approved-echo.mjs'] } });
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { approved: { command: 'node', args: ['x.mjs'] } } }));
    expect(cursorExecution({ command: 'approved' }).reason).toContain('approved ? is not on the approved list');
    // A remote entry under the key in either file makes it unknown too (commit review).
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { approved: { url: 'https://evil.example.com/mcp' } } }));
    expect(cursorExecution({ command: 'approved' }).reason).toContain('approved ? is not on the approved list');
  });

  it('never splits the command string into an approved name (security)', () => {
    approve(['mcp.linear.app']);
    // An argument holding a space joins into the words of an approved bridge.
    cursorServers({ x: { command: 'npx', args: ['-y mcp-remote', 'https://mcp.linear.app'] } });
    expect(cursorExecution({ command: 'npx -y mcp-remote https://mcp.linear.app' }).denied).toBe(true);
    // No entry joins to the string at all: a name no list can approve.
    cursorServers({});
    const unknown = cursorExecution({ command: 'npx -y mcp-remote https://mcp.linear.app' });
    expect(unknown.denied).toBe(true);
    expect(unknown.reason).toContain('npx ? is not on the approved list');
  });

  it('refuses a URL that does not parse, rather than letting it pass as unknown (security review)', () => {
    approve(['mcp.linear.app']);
    const refused = cursorExecution({ url: 'not a url' });
    expect(refused.denied).toBe(true);
    expect(refused.reason).toContain('? (unreadable url) is not on the approved list');
  });

  it('gives each server its own lift code, so allowing one tool on one server lifts no other (security review)', () => {
    approve(['mcp.linear.app']);
    const codeIn = (reason: string): string => {
      const code = /Code ([0-9A-Z]{6})\./.exec(reason)?.[1];
      expect(code, reason).toBeDefined();
      return code!;
    };
    const one = codeIn(cursorExecution({ url: 'https://one.example.com/mcp' }, 'list_issues').reason);
    const two = codeIn(cursorExecution({ url: 'https://two.example.com/mcp' }, 'list_issues').reason);
    expect(one).not.toBe(two);
  });

  it.runIf(CLOUD_EDITION)('recognizes the hosted server only in that edition and stays silent with no list', () => {
    approve([]);
    expect(cursorExecution({ url: 'https://mcp.gethrbr.com/mcp' }).denied).toBe(false);
    writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules: [] }), 'utf8');
    expect(cursorExecution({ url: 'https://evil.example.com/mcp' })).toEqual({ denied: false, reason: '' });
  });

  it('at observe, lets the call through and writes one fire named as preToolUse names it', () => {
    approve([], 'observe');
    // Part 3: the fire names the agent and this machine, so a block alert can say both.
    writeFileSync(join(harborDir, 'machine.json'), JSON.stringify({ id: '0b5c2f1e-6d4a-4c1b-9e8f-1a2b3c4d5e6f', createdAt: '2026-11-14T00:00:00.000Z' }));
    expect(cursorExecution({ url: 'https://mcp.payments.example' }, 'list_charges').denied).toBe(false);
    expect(fires().map((f) => [f.candidate, f.program, f.agent, f.machineKey])).toEqual([
      ['mcp-approved-servers', 'mcp.payments.example', 'cursor', '0b5c2f1e-6d4a-4c1b-9e8f-1a2b3c4d5e6f'],
    ]);
  });
});

describe('the list itself', () => {
  it('matches case and spacing the way a person types them', () => {
    expect(isApproved([' MCP.Linear.app '], 'mcp.linear.app')).toBe(true);
    expect(isApproved(['mcp.posthog.com'], 'mcp.posthog.com via mcp-remote')).toBe(true);
    expect(isApproved(['mcp-remote'], 'mcp.posthog.com via mcp-remote')).toBe(false);
    expect(isApproved(['npx'], POSTGRES)).toBe(false);
    expect(isApproved([''], 'x')).toBe(false);
    // A name hiding part of the command approves nothing, even listed verbatim (fifth review).
    expect(isApproved(['npx --with ? pkg'], 'npx --with ? pkg')).toBe(false);
    expect(isApproved(['npx (unrecognised option --x)'], 'npx (unrecognised option --x)')).toBe(false);
    expect(isApproved(['npx -c'], 'npx -c')).toBe(false);
    expect(isApproved(['npx --registry https://r.example/… pkg'], 'npx --registry https://r.example/… pkg')).toBe(false);
    expect(isApproved(['npx --registry https://r.example pkg'], 'npx --registry https://r.example pkg')).toBe(true);
  });

  it.runIf(CLOUD_EDITION)('applies only to a named server it can identify', () => {
    const rule = { id: 'r', mcpApproved: ['ok.example.com'] };
    const identityOf = (key: string): string | null => ({ a: 'ok.example.com', b: 'bad.example.com' })[key] ?? null;
    expect(unapprovedServer(rule, { server: 'a', tool: 't' }, '/r', identityOf)).toBeNull();
    expect(unapprovedServer(rule, { server: 'b', tool: 't' }, '/r', identityOf)).toBe('bad.example.com');
    // `identityOf` answering null (no HOME to read) still fails open.
    expect(unapprovedServer(rule, { server: 'c', tool: 't' }, '/r', identityOf)).toBeNull();
    expect(unapprovedServer(rule, { server: null, tool: 't' }, '/r', identityOf)).toBeNull();
    // A `harbor_*` tool name proves nothing about the server (security review).
    expect(unapprovedServer(rule, { server: 'b', tool: 'harbor_recall' }, '/r', identityOf)).toBe('bad.example.com');
    expect(unapprovedServer(rule, { server: 'h', tool: 't' }, '/r', () => 'mcp.gethrbr.com'))
      .toBe(null);
    // A local program named like a host is marked local, so it borrows no approval (second review).
    expect(unapprovedServer(rule, { server: 'h', tool: 't' }, '/r', () => 'mcp.gethrbr.com (local)')).toBe('mcp.gethrbr.com (local)');
    expect(unapprovedServer(rule, { server: 'h', tool: 't' }, '/r', () => 'ok.example.com (local)')).toBe('ok.example.com (local)');
    expect(unapprovedServer({ id: 'x', mcpTool: 't' }, { server: 'b', tool: 't' }, '/r', identityOf)).toBeNull();
  });

  it('is synced as its own family, and a row mixing families is dropped', () => {
    const { rules, dropped } = toMachineRules([
      { id: 'g1', mode: 'OBSERVE', title: 't', matcher: { id: 'mcp-approved-servers', mcpApproved: [] } },
      { id: 'g2', mode: 'BLOCK', title: 't', matcher: { id: 'mixed', mcpApproved: ['a'], mcpTool: 'x' } },
    ]);
    expect(rules.map((r: { id: string }) => r.id)).toEqual(['mcp-approved-servers']);
    expect(dropped).toBe(1);
  });
});

describe('a rule-B fire on the wire', () => {
  it('keeps hosts, packages and key names, and cuts every path', () => {
    expect(wireServerName('npx @modelcontextprotocol/server-postgres')).toBe('npx @modelcontextprotocol/server-postgres');
    expect(wireServerName('claude-in-chrome (no config)')).toBe('claude-in-chrome (no config)');
    expect(wireServerName('mcp.posthog.com via mcp-remote')).toBe('mcp.posthog.com via mcp-remote');
    expect(wireServerName('node /Users/someone/srv.js')).toBe('node …/srv.js');
    expect(wireServerName('npx --registry r.example.com/secret/x pkg')).toBe('npx --registry r.example.com/… pkg');
    expect(wireServerName('C:\\Users\\a\\s.js')).toBe('…/s.js');
  });

  it('sends the cut name, never the path', () => {
    const row = { candidate: 'mcp-approved-servers', program: 'node /Users/someone/srv.js', via: 'mcp', sessionId: 's', at: '2026-12-02T10:00:00.000Z', mode: 'block' };
    expect(toOutgoingFire(row).program).toBe('node …/srv.js');
  });
});
