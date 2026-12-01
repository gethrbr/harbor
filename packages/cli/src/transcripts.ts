// The tool calls this machine's agents already made, read off the agents' own
// transcripts, so a rule can be tested against last month's commands before it
// is switched to block. Claude Code, Codex and Cursor each write every tool
// call to a local JSONL file.
//
// Nothing here leaves the machine; `harbor guardrail test --share` sends two
// integers and a rule id. The formats are undocumented: a line that cannot be
// parsed is not counted, never an error, and the reader reports how many files
// it read per vendor, so a zero reads as "nothing read", not "nothing matched".

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export type TranscriptVendor = 'claude' | 'codex' | 'cursor';

/** One tool call an agent made, in the three shapes a guardrail family can match. */
export type PastCall =
  | { readonly kind: 'command'; readonly command: string; readonly cwd: string | null; readonly session: string; readonly vendor: TranscriptVendor }
  | { readonly kind: 'file'; readonly tool: string; readonly path: string; readonly cwd: string | null; readonly session: string; readonly vendor: TranscriptVendor }
  | {
      readonly kind: 'mcp';
      readonly tool: string;
      readonly session: string;
      readonly vendor: TranscriptVendor;
      /** When it was made, where the vendor stamps lines (Cursor does not). */
      readonly at?: number;
    };

/**
 * Narrows a read to lines containing `needle`, checked before a line is parsed. A
 * transcript day can run to hundreds of megabytes, nearly all of it lines a caller
 * looking for one tool will never use, and parsing them is most of the cost.
 */
export interface HistoryFilter {
  readonly needle?: string;
}

export interface TranscriptRoots {
  readonly claude: string;
  readonly codex: string;
  readonly cursor: string;
}

/** Where each agent keeps its transcripts, honouring the same overrides the agents do. */
export function transcriptRoots(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): TranscriptRoots {
  const claudeDir = env['CLAUDE_CONFIG_DIR']?.trim() ? env['CLAUDE_CONFIG_DIR'] : join(home, '.claude');
  const codexDir = env['CODEX_HOME']?.trim() ? env['CODEX_HOME'] : join(home, '.codex');
  return {
    claude: join(claudeDir as string, 'projects'),
    codex: join(codexDir as string, 'sessions'),
    cursor: join(home, '.cursor', 'projects'),
  };
}

/** A command longer than this is kept by its head: matchers read the first tokens. */
const MAX_COMMAND = 10_000;

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** Every `.jsonl` under `dir`, to `depth` levels, modified at or after `since`. */
async function jsonlFiles(dir: string, depth: number, since: number): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) out.push(...(await jsonlFiles(path, depth - 1, since)));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    try {
      if ((await stat(path)).mtimeMs >= since) out.push(path);
    } catch {
      // Gone between the listing and the stat: nothing to read.
    }
  }
  return out;
}

async function* lines(path: string): AsyncGenerator<string> {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) yield line;
  } finally {
    reader.close();
    stream.destroy();
  }
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** `["bash", "-lc", "git push"]` is the command `git push`; any other array is joined. */
function commandOf(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value.slice(0, MAX_COMMAND);
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) return null;
  const parts = value as string[];
  if (parts.length >= 3 && /(^|\/)(ba|z|da)?sh$/.test(parts[0]!) && (parts[1] === '-c' || parts[1] === '-lc')) {
    return parts[2]!.slice(0, MAX_COMMAND);
  }
  return parts.length === 0 ? null : parts.join(' ').slice(0, MAX_COMMAND);
}

/** The tool calls in one Claude Code or Cursor `message.content` array. */
function contentCalls(
  content: unknown,
  base: { readonly cwd: string | null; readonly session: string; readonly vendor: TranscriptVendor },
  seen: Set<string>,
  at?: number
): PastCall[] {
  if (!Array.isArray(content)) return [];
  const out: PastCall[] = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b['type'] !== 'tool_use') continue;
    // A resumed or forked session copies its history into a new file; the id is the call.
    const id = str(b['id']);
    if (id !== null) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const name = str(b['name']);
    const input = (b['input'] ?? {}) as Record<string, unknown>;
    if (name === null) continue;
    if (name === 'Bash' || name === 'Shell') {
      const command = commandOf(input['command']);
      if (command !== null) out.push({ kind: 'command', command, ...base });
    } else if (FILE_TOOLS.has(name)) {
      const path = str(input['file_path']) ?? str(input['notebook_path']);
      if (path !== null) out.push({ kind: 'file', tool: name, path, ...base });
    } else if (name.startsWith('mcp__')) {
      out.push({
        kind: 'mcp',
        tool: name,
        session: base.session,
        vendor: base.vendor,
        ...(at === undefined ? {} : { at }),
      });
    }
  }
  return out;
}

/**
 * Claude Code: `<projects>/<repo-slug>/<session>.jsonl`, and a subagent's transcript one
 * level deeper. Each assistant line carries its own `timestamp`, `cwd` and `sessionId`.
 */
async function claudeCalls(
  root: string,
  since: number,
  seen: Set<string>,
  sink: (c: PastCall) => void,
  filter: HistoryFilter
): Promise<number> {
  const files = await jsonlFiles(root, 3, since);
  for (const file of files) {
    for await (const line of lines(file)) {
      if (!line.includes('"tool_use"')) continue;
      if (filter.needle !== undefined && !line.includes(filter.needle)) continue;
      const row = parse(line);
      if (row === null || row['type'] !== 'assistant') continue;
      const at = Date.parse(str(row['timestamp']) ?? '');
      if (Number.isFinite(at) && at < since) continue;
      const message = (row['message'] ?? {}) as Record<string, unknown>;
      const base = { cwd: str(row['cwd']), session: str(row['sessionId']) ?? file, vendor: 'claude' as const };
      for (const call of contentCalls(message['content'], base, seen, Number.isFinite(at) ? at : undefined)) sink(call);
    }
  }
  return files.length;
}

/**
 * The object literal starting at `from` (a `{`), by brace depth outside JSON strings, so a
 * command containing `}` is not cut short. `null` when it never closes.
 */
function objectAt(code: string, from: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return code.slice(from, i + 1);
  }
  return null;
}

/** The arguments of every `exec_command({...})` a Codex code-mode `exec` call ran. */
function codeModeCommands(code: string): Array<{ command: string | null; cwd: string | null }> {
  const out: Array<{ command: string | null; cwd: string | null }> = [];
  for (const match of code.matchAll(/exec_command\(\s*\{/g)) {
    const literal = objectAt(code, match.index! + match[0].length - 1);
    const args = literal === null ? null : parse(literal);
    if (args === null) continue;
    out.push({ command: commandOf(args['cmd'] ?? args['command']), cwd: str(args['workdir']) });
  }
  return out;
}

/**
 * Codex: `<sessions>/YYYY/MM/DD/rollout-*.jsonl`. A shell call has had three spellings
 * across versions: a `function_call` named `shell` or `exec_command` with JSON arguments,
 * a `local_shell_call` with an argv, and a code-mode `custom_tool_call` named
 * `exec` whose JavaScript calls `tools.exec_command({...})`. All three are read.
 */
async function codexCalls(
  root: string,
  since: number,
  seen: Set<string>,
  sink: (c: PastCall) => void,
  filter: HistoryFilter
): Promise<number> {
  const files = await jsonlFiles(root, 4, since);
  for (const file of files) {
    let cwd: string | null = null;
    let session = file;
    for await (const line of lines(file)) {
      // The session's own line carries its cwd and id, so it passes any filter.
      if (filter.needle !== undefined && !line.includes(filter.needle) && !line.includes('"session_meta"')) continue;
      const row = parse(line);
      if (row === null) continue;
      const payload = (row['payload'] ?? {}) as Record<string, unknown>;
      if (row['type'] === 'session_meta') {
        cwd = cwd ?? str(payload['cwd']);
        session = str(payload['id']) ?? session;
        continue;
      }
      if (row['type'] !== 'response_item') continue;
      const at = Date.parse(str(row['timestamp']) ?? '');
      if (Number.isFinite(at) && at < since) continue;
      const id = str(payload['call_id']) ?? str(payload['id']);
      if (id !== null) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const type = payload['type'];
      const name = str(payload['name']);
      const found: Array<{ command: string | null; cwd: string | null }> = [];
      if (type === 'function_call' && (name === 'shell' || name === 'exec_command' || name === 'container.exec')) {
        const args = parse(str(payload['arguments']) ?? '') ?? {};
        found.push({ command: commandOf(args['cmd'] ?? args['command']), cwd: str(args['workdir']) });
      } else if (type === 'local_shell_call') {
        const action = (payload['action'] ?? {}) as Record<string, unknown>;
        found.push({ command: commandOf(action['command']), cwd: str(action['working_directory']) });
      } else if (type === 'custom_tool_call' && name === 'exec') {
        found.push(...codeModeCommands(str(payload['input']) ?? ''));
      } else if (type === 'function_call' && name !== null && name.startsWith('mcp__')) {
        sink({ kind: 'mcp', tool: name, session, vendor: 'codex', ...(Number.isFinite(at) ? { at } : {}) });
      }
      for (const f of found) {
        if (f.command !== null) sink({ kind: 'command', command: f.command, cwd: f.cwd ?? cwd, session, vendor: 'codex' });
      }
    }
  }
  return files.length;
}

/**
 * Cursor: `<projects>/<slug>/agent-transcripts/<id>/<id>.jsonl`, lines shaped like Claude
 * Code's but with no timestamp and no cwd, so the window is the file's own mtime.
 */
async function cursorCalls(
  root: string,
  since: number,
  seen: Set<string>,
  sink: (c: PastCall) => void,
  filter: HistoryFilter
): Promise<number> {
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let read = 0;
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const files = await jsonlFiles(join(root, project.name, 'agent-transcripts'), 2, since);
    read += files.length;
    for (const file of files) {
      for await (const line of lines(file)) {
        if (!line.includes('"tool_use"')) continue;
        if (filter.needle !== undefined && !line.includes(filter.needle)) continue;
        const row = parse(line);
        if (row === null || row['role'] !== 'assistant') continue;
        const message = (row['message'] ?? {}) as Record<string, unknown>;
        for (const call of contentCalls(message['content'], { cwd: null, session: file, vendor: 'cursor' }, seen)) sink(call);
      }
    }
  }
  return read;
}

export interface HistoryRead {
  /** Transcript files read, per vendor, so "nothing matched" and "nothing read" differ. */
  readonly files: Readonly<Record<TranscriptVendor, number>>;
}

/**
 * Every tool call the three agents recorded on this machine since `since`, handed to
 * `sink` one at a time so a large history is never held in memory whole.
 */
export async function readHistory(
  since: number,
  sink: (call: PastCall) => void,
  roots: TranscriptRoots = transcriptRoots(),
  filter: HistoryFilter = {}
): Promise<HistoryRead> {
  const seen = new Set<string>();
  const claude = await claudeCalls(roots.claude, since, seen, sink, filter);
  const codex = await codexCalls(roots.codex, since, seen, sink, filter);
  const cursor = await cursorCalls(roots.cursor, since, seen, sink, filter);
  return { files: { claude, codex, cursor } };
}
