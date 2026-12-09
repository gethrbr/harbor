// What Claude Code actually sent of each MCP server's tools, read from a session's
// transcript. The same method context-tax uses (src/evidence/record.ts there),
// ported, never connecting to a server.
//
// Claude Code writes each block it puts in front of the model into the transcript as
// an `attachment` line:
//
//   - `deferred_tools_delta`: the tool list. `addedNames[i]` is a tool, `addedLines[i]`
//     the line the model got for it (a deferring client sends a tool's name and nothing
//     else until something loads it). `removedNames` takes tools out again, so a server
//     that disconnects mid-session stops counting and one that connects late starts.
//   - `mcp_instructions_delta`: each server's instructions, `addedNames[i]` the server
//     and `addedBlocks[i]` its text.
//   - `prompt_snapshot`: `tools` holds whole definitions; an `mcp__` one there was
//     loaded up front, so its schema is in the prompt too.
//
// A server's size is the characters of its tool lines (one newline each), its
// instructions and its loaded schemas, at about 4 characters a token. An MCP tool is
// named `mcp__<server>__<tool>`, so the split by server is the name's middle part.
//
// The newest transcripts of the project are read, newest first, and the first one that
// recorded a tool list wins. A session a person started beats one a script started
// (`entrypoint: sdk-*`), since `claude -p` often runs with servers switched off. Only
// lengths and names leave this file: the text of the lines is measured and dropped.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

import { lines } from '../transcripts.js';

/** One server, as the session sent it. */
export interface McpServerSent {
  /** The server as its tools are prefixed: `acme`, `claude_ai_Gmail`, `plugin_kit_db`. */
  readonly server: string;
  readonly tools: number;
  readonly chars: number;
}

/** How many of a project's newest transcripts are opened looking for a tool list. */
export const MAX_TRANSCRIPTS = 20;

const ATTACHMENT_HINT = '"type":"attachment"';
const TYPE_MARK = '"attachment":{"type":"';
const HEADLESS_HINT = '"entrypoint":"sdk';

/** `mcp__acme__search` → `acme`; null for a tool that is not an MCP tool. */
export function mcpServerOf(name: string): string | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const split = rest.indexOf('__');
  // No `__` (-1), an empty server name (0), or nothing after the separator: not an MCP tool.
  if (split <= 0 || rest.slice(split + 2).length === 0) return null;
  return rest.slice(0, split);
}

/** A server name as the client writes it into a tool name: `my.server` → `my_server`. */
function toolPrefixName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** The attachment's type, read without parsing the line. */
function sniffType(line: string): string | null {
  const at = line.indexOf(TYPE_MARK);
  if (at === -1) return null;
  const start = at + TYPE_MARK.length;
  const end = line.indexOf('"', start);
  return end === -1 ? null : line.slice(start, end);
}

interface Accumulator {
  /** Tool name to the characters of its line. A map: a compaction sends the whole list again. */
  readonly toolLines: Map<string, number>;
  readonly instructions: Map<string, number>;
  readonly schemas: Map<string, { tools: number; chars: number }>;
  sawToolList: boolean;
  sawSnapshotTools: boolean;
}

function record(acc: Accumulator, type: string, attachment: Record<string, unknown>): void {
  if (type === 'deferred_tools_delta') {
    const names = strings(attachment['addedNames']);
    const shown = strings(attachment['addedLines']);
    names.forEach((name, index) => acc.toolLines.set(name, (shown[index] ?? name).length + 1));
    for (const name of strings(attachment['removedNames'])) acc.toolLines.delete(name);
    if (names.length > 0) acc.sawToolList = true;
    return;
  }
  if (type === 'mcp_instructions_delta') {
    const names = strings(attachment['addedNames']);
    const blocks = strings(attachment['addedBlocks']);
    names.forEach((name, index) => acc.instructions.set(toolPrefixName(name), (blocks[index] ?? '').length));
    for (const name of strings(attachment['removedNames'])) acc.instructions.delete(toolPrefixName(name));
    return;
  }
  // `prompt_snapshot`: the first one with tools is enough, it is written again after each compaction.
  if (acc.sawSnapshotTools || !Array.isArray(attachment['tools'])) return;
  acc.sawSnapshotTools = true;
  for (const entry of attachment['tools']) {
    const tool = asRecord(entry);
    const name = tool === null || typeof tool['name'] !== 'string' ? null : tool['name'];
    const server = name === null ? null : mcpServerOf(name);
    if (tool === null || server === null) continue;
    // The three fields a tool definition has on the API, the schema under any of its spellings.
    const chars = JSON.stringify({
      name,
      description: typeof tool['description'] === 'string' ? tool['description'] : '',
      input_schema: tool['schema'] ?? tool['input_schema'] ?? tool['inputSchema'] ?? {},
    }).length;
    const held = acc.schemas.get(server) ?? { tools: 0, chars: 0 };
    acc.schemas.set(server, { tools: held.tools + 1, chars: held.chars + chars });
  }
}

/** What one transcript sent, per server. Null when it recorded no tool list at all. */
export async function mcpSentIn(path: string): Promise<{ servers: McpServerSent[]; headless: boolean } | null> {
  const acc: Accumulator = { toolLines: new Map(), instructions: new Map(), schemas: new Map(), sawToolList: false, sawSnapshotTools: false };
  let headless = false;
  try {
    for await (const line of lines(path)) {
      if (!line.includes(ATTACHMENT_HINT)) continue;
      const type = sniffType(line);
      if (type !== 'deferred_tools_delta' && type !== 'mcp_instructions_delta' && type !== 'prompt_snapshot') continue;
      if (type === 'prompt_snapshot' && (acc.sawSnapshotTools || !line.includes('"tools":['))) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const row = asRecord(parsed);
      const attachment = asRecord(row?.['attachment']);
      // A subagent's own list is its own window, not this session's.
      if (row === null || attachment === null || row['isSidechain'] === true) continue;
      if (line.includes(HEADLESS_HINT)) headless = true;
      record(acc, type, attachment);
    }
  } catch {
    return null;
  }
  if (!acc.sawToolList && acc.instructions.size === 0 && acc.schemas.size === 0) return null;

  const byServer = new Map<string, { tools: number; chars: number }>();
  const at = (server: string): { tools: number; chars: number } => {
    const found = byServer.get(server) ?? { tools: 0, chars: 0 };
    byServer.set(server, found);
    return found;
  };
  for (const [name, chars] of acc.toolLines) {
    const server = mcpServerOf(name);
    if (server === null) continue;
    const entry = at(server);
    entry.tools += 1;
    entry.chars += chars;
  }
  for (const [server, chars] of acc.instructions) at(server).chars += chars;
  for (const [server, loaded] of acc.schemas) {
    const entry = at(server);
    entry.chars += loaded.chars;
    // Loaded up front, so it is in no deferred list and its tools were not counted yet.
    if (entry.tools === 0) entry.tools = loaded.tools;
  }
  const servers = [...byServer.entries()]
    .map(([server, { tools, chars }]) => ({ server, tools, chars }))
    .sort((a, b) => b.chars - a.chars || a.server.localeCompare(b.server));
  return { servers, headless };
}

/**
 * The MCP servers the newest session in a Claude Code project folder was sent, biggest
 * first. Null when no transcript there recorded a tool list (no session yet, or a client
 * too old to write one): the caller then says "not counted" rather than zero. An empty
 * list is a real answer: the session was sent no MCP tools.
 */
export async function claudeMcpSent(projectDir: string, maxFiles: number = MAX_TRANSCRIPTS): Promise<McpServerSent[] | null> {
  let names: string[];
  try {
    names = (await fsp.readdir(projectDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  const dated: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of names) {
    const path = join(projectDir, name);
    try {
      dated.push({ path, mtimeMs: (await fsp.stat(path)).mtimeMs });
    } catch {
      // Gone between the listing and the stat.
    }
  }
  dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let scripted: McpServerSent[] | null = null;
  for (const { path } of dated.slice(0, maxFiles)) {
    const found = await mcpSentIn(path);
    if (found === null) continue;
    if (!found.headless) return found.servers;
    scripted ??= found.servers;
  }
  return scripted;
}

/**
 * A server's name in the screen's words: a claude.ai connector `claude_ai_Google_Calendar`
 * → `Google Calendar (claude.ai)`, kept apart from a local server of the same name; a
 * plugin's `plugin_context7_context7` → `context7`; anything else as it is.
 */
export function serverLabel(server: string): string {
  if (server.startsWith('claude_ai_')) return `${server.slice('claude_ai_'.length).replace(/_/g, ' ')} (claude.ai)`;
  if (!server.startsWith('plugin_')) return server;
  const rest = server.slice('plugin_'.length);
  // `plugin_<plugin>_<server>`; when both are the same name, say it once.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === '_' && rest.slice(0, half) === rest.slice(half + 1)) return rest.slice(0, half);
  return rest;
}
