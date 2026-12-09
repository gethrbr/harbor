// Claude Code's MCP tool lists, measured from what its newest session was sent.
//
// Every transcript here is invented, written to the shape Claude Code records (the
// same shape context-tax's own record tests use): `attachment` lines of type
// `deferred_tools_delta`, `mcp_instructions_delta` and `prompt_snapshot`. Every HOME is
// a scratch folder.

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ContextPart } from '../knowledge/contract.js';
import { contextCosts } from '../knowledge/cost.js';
import { claudeMcpSent, mcpSentIn, serverLabel } from '../knowledge/mcp-sent.js';

function attachment(body: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    attachment: body,
    type: 'attachment',
    timestamp: '2026-12-01T09:59:00.000Z',
    rendered: [{ content: 'x' }],
    entrypoint: 'cli',
    cwd: '/repo',
    sessionId: 's1',
    version: '2.1.300',
    ...extra,
  });
}

function reply(id: string): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    cwd: '/repo',
    timestamp: '2026-12-01T10:00:00.000Z',
    message: { id, content: [], usage: { input_tokens: 0, cache_creation_input_tokens: 50_000, cache_read_input_tokens: 0, output_tokens: 1 } },
  });
}

const OWN_TOOLS = ['Monitor', 'WebSearch'];
const ACME = ['mcp__acme__search', 'mcp__acme__fetch'];
const CALENDAR = ['mcp__claude_ai_Google_Calendar__list_events', 'mcp__claude_ai_Google_Calendar__create_event', 'mcp__claude_ai_Google_Calendar__authenticate'];
const lineChars = (names: readonly string[]): number => names.reduce((sum, name) => sum + name.length + 1, 0);

/** A session that was sent two servers: acme with instructions, the calendar connector without. */
const TWO_SERVERS = [
  attachment({ type: 'deferred_tools_delta', addedNames: [...OWN_TOOLS, ...ACME, ...CALENDAR], addedLines: [...OWN_TOOLS, ...ACME, ...CALENDAR], removedNames: [] }),
  attachment({ type: 'mcp_instructions_delta', addedNames: ['acme'], addedBlocks: ['a'.repeat(400)] }),
  reply('m1'),
];

/** A session with a tool list and no MCP tool in it. */
const NO_SERVERS = [attachment({ type: 'deferred_tools_delta', addedNames: OWN_TOOLS, addedLines: OWN_TOOLS, removedNames: [] }), reply('m1')];

let home: string;
let projectDir: string;
let repoPath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-mcp-sent-'));
  projectDir = join(home, '.claude', 'projects', 'proj');
  repoPath = join(home, 'repo');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(repoPath, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function transcript(name: string, rows: readonly string[], ageSeconds = 0): string {
  const path = join(projectDir, name);
  writeFileSync(path, rows.join('\n') + '\n');
  const at = Date.now() / 1000 - ageSeconds;
  utimesSync(path, at, at);
  return path;
}

async function mcpParts(): Promise<ContextPart[]> {
  const costs = await contextCosts(
    ['claude'],
    [{ id: 'r1', name: 'repo', path: repoPath }],
    { home, claudeDir: join(home, '.claude'), codexDir: join(home, '.codex'), cursorDir: join(home, '.cursor') },
    () => 'proj'
  );
  const parts = costs.find((cost) => cost.agent === 'claude')?.parts ?? [];
  return parts.filter((part) => part.label.endsWith(' tools') || part.label === 'MCP tool lists');
}

describe('reading what a session sent of each MCP server', () => {
  it('splits the tool list by server: tool lines plus instructions, and nothing of the client\'s own tools', async () => {
    const found = await mcpSentIn(transcript('s1.jsonl', TWO_SERVERS));
    expect(found?.headless).toBe(false);
    expect(found?.servers).toEqual([
      { server: 'acme', tools: 2, chars: lineChars(ACME) + 400 },
      { server: 'claude_ai_Google_Calendar', tools: 3, chars: lineChars(CALENDAR) },
    ]);
  });

  it('follows the list through the session: a server that leaves stops counting, one that connects late counts', async () => {
    const found = await mcpSentIn(
      transcript('s1.jsonl', [
        attachment({ type: 'deferred_tools_delta', addedNames: ['mcp__gone__x'], addedLines: ['mcp__gone__x'] }),
        reply('m1'),
        attachment({ type: 'deferred_tools_delta', addedNames: ['mcp__late__x'], addedLines: ['mcp__late__x'], removedNames: ['mcp__gone__x'] }),
        // A compaction sends the whole list again: counted once.
        attachment({ type: 'deferred_tools_delta', addedNames: ['mcp__late__x'], addedLines: ['mcp__late__x'] }),
      ])
    );
    expect(found?.servers).toEqual([{ server: 'late', tools: 1, chars: 'mcp__late__x'.length + 1 }]);
  });

  it('counts the schema of a server loaded up front, and files instructions under the tool prefix', async () => {
    const tool = { name: 'mcp__my_server__query', description: 'd'.repeat(30), inputSchema: { type: 'object' } };
    const size = JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }).length;
    const found = await mcpSentIn(
      transcript('s1.jsonl', [
        attachment({ type: 'prompt_snapshot', systemPrompt: ['p'], tools: [{ name: 'Bash', description: 'b', schema: {} }, tool] }),
        attachment({ type: 'mcp_instructions_delta', addedNames: ['my.server'], addedBlocks: ['i'.repeat(50)] }),
      ])
    );
    expect(found?.servers).toEqual([{ server: 'my_server', tools: 1, chars: size + 50 }]);
  });

  it('leaves a subagent\'s own list out', async () => {
    const found = await mcpSentIn(
      transcript('s1.jsonl', [
        ...NO_SERVERS,
        attachment({ type: 'deferred_tools_delta', addedNames: ACME, addedLines: ACME }, { isSidechain: true }),
      ])
    );
    expect(found?.servers).toEqual([]);
  });

  it('is null for a transcript that recorded no tool list, so the caller does not say zero', async () => {
    expect(await mcpSentIn(transcript('s1.jsonl', [reply('m1')]))).toBeNull();
  });
});

describe('picking the session', () => {
  it('takes the newest transcript that recorded a list', async () => {
    transcript('old.jsonl', TWO_SERVERS, 3_600);
    transcript('new.jsonl', NO_SERVERS, 60);
    transcript('newest-no-list.jsonl', [reply('m1')], 0);
    expect(await claudeMcpSent(projectDir)).toEqual([]);
  });

  it('prefers a session a person started over a newer scripted one', async () => {
    transcript('person.jsonl', TWO_SERVERS, 3_600);
    transcript('script.jsonl', NO_SERVERS.map((row) => row.replace('"entrypoint":"cli"', '"entrypoint":"sdk-cli"')), 0);
    expect((await claudeMcpSent(projectDir))?.map((server) => server.server)).toEqual(['acme', 'claude_ai_Google_Calendar']);
  });

  it('falls back to a scripted session when it is the only one', async () => {
    transcript('script.jsonl', NO_SERVERS.map((row) => row.replace('"entrypoint":"cli"', '"entrypoint":"sdk-cli"')), 0);
    expect(await claudeMcpSent(projectDir)).toEqual([]);
  });

  it('is null with no project folder at all', async () => {
    expect(await claudeMcpSent(join(home, '.claude', 'projects', 'missing'))).toBeNull();
  });
});

describe('the cost screen\'s parts', () => {
  beforeEach(() => {
    writeFileSync(join(repoPath, '.mcp.json'), JSON.stringify({ mcpServers: { acme: { command: 'acme-mcp' } } }));
  });

  it('a project with two MCP servers: one measured part per server', async () => {
    transcript('s1.jsonl', TWO_SERVERS);
    expect(await mcpParts()).toEqual([
      { label: 'acme tools', path: null, tokens: Math.ceil((lineChars(ACME) + 400) / 4), measured: true },
      { label: 'Google Calendar (claude.ai) tools', path: null, tokens: Math.ceil(lineChars(CALENDAR) / 4), measured: true },
    ]);
  });

  it('a transcript with none: no tools part, even with a server configured, since nothing was sent', async () => {
    transcript('s1.jsonl', NO_SERVERS);
    expect(await mcpParts()).toEqual([]);
  });

  it('no transcript at all: stays unmeasured', async () => {
    expect(await mcpParts()).toEqual([{ label: 'MCP tool lists', path: null, tokens: null, measured: false }]);
  });
});

describe('server labels', () => {
  it('says a connector or a plugin server in plain words', () => {
    expect(serverLabel('acme')).toBe('acme');
    expect(serverLabel('claude_ai_Google_Calendar')).toBe('Google Calendar (claude.ai)');
    expect(serverLabel('plugin_context7_context7')).toBe('context7');
    expect(serverLabel('plugin_kit_db')).toBe('kit_db');
  });

  it('keeps two servers apart when they would read the same', async () => {
    mkdirSync(projectDir, { recursive: true });
    const names = ['mcp__plugin_kit_kit__a', 'mcp__kit__b'];
    transcript('s1.jsonl', [attachment({ type: 'deferred_tools_delta', addedNames: names, addedLines: names })]);
    expect((await mcpParts()).map((part) => part.label).sort()).toEqual(['kit tools', 'plugin_kit_kit tools']);
  });
});
