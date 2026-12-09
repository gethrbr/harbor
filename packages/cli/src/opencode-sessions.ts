// OpenCode's sessions, read from its SQLite database: the tool calls (for the
// guardrail "would this have been stopped" history), the skills used and the
// model turns (for usage counts).
//
// OpenCode keeps no transcript files. Its sessions are rows in `opencode.db`
// (`opencode-paths.ts`), in one of three layouts, all read here:
// - 2.x today: `session_v2`, `session_message` (one row per message, assistant
//   content moved out) and `session_part` (one row per assistant part);
// - 2.x before part rows (or with `experimental.part_rows: false`): the assistant's
//   `content[]` inside `session_message.data`;
// - 1.x: `session`, `message` (`data.role`) and `part` (`data.type === "tool"`,
//   `data.tool`, `data.state.input`).
// The file is opened read-only, so a running OpenCode is never disturbed.
// `node:sqlite` needs Node 22.5 or later; on an older Node, OpenCode itself is asked
// for the sessions of the folders given (`opencode session list` and `export`), and
// with none, or no answer, the read says so (`unavailable: 'no-sqlite'`).

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { posix, win32 } from 'node:path';

/** One tool call OpenCode recorded, in the shapes a guardrail family matches. */
export type OpenCodeCall =
  | { readonly kind: 'command'; readonly command: string; readonly cwd: string | null; readonly session: string; readonly at?: number; readonly id: string | null }
  | { readonly kind: 'file'; readonly tool: string; readonly path: string; readonly cwd: string | null; readonly session: string; readonly at?: number; readonly id: string | null }
  | { readonly kind: 'mcp'; readonly tool: string; readonly session: string; readonly at?: number; readonly id: string | null };

/** One time a skill was loaded through OpenCode's `skill` tool. */
export interface OpenCodeSkillUse {
  readonly name: string;
  readonly at?: number;
  readonly id: string | null;
  readonly cwd: string | null;
}

/** One billed model reply. */
export interface OpenCodeTurn {
  readonly at?: number;
  readonly id: string | null;
  readonly cwd: string | null;
}

export interface OpenCodeHistory {
  readonly calls: readonly OpenCodeCall[];
  readonly skillUses: readonly OpenCodeSkillUse[];
  readonly turns: readonly OpenCodeTurn[];
  /** Sessions read. */
  readonly sessions: number;
  /** Why nothing was read: no database, no `node:sqlite`, or a file it could not open. */
  readonly unavailable?: 'no-db' | 'no-sqlite' | 'unreadable';
}

const EMPTY: Omit<OpenCodeHistory, 'unavailable'> = { calls: [], skillUses: [], turns: [], sessions: 0 };

/** The Claude Code file tools a guardrail matches, by OpenCode's name. */
const FILE_TOOLS: Readonly<Record<string, string>> = { edit: 'Edit', write: 'Write', read: 'Read' };

const PATCH_TARGET = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

interface Statement {
  all(...params: unknown[]): unknown[];
}
interface Database {
  prepare(sql: string): Statement;
  close(): void;
}
type DatabaseCtor = new (path: string, options: { readOnly: boolean }) => Database;

async function sqlite(): Promise<DatabaseCtor | null> {
  try {
    const mod = (await import('node:sqlite')) as unknown as { DatabaseSync?: DatabaseCtor };
    return mod.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function json(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string') return {};
  try {
    return record(JSON.parse(text));
  } catch {
    return {};
  }
}

/** A path made whole against the session's folder, in that folder's own flavour (POSIX or Windows). */
function against(path: string, cwd: string | null): string {
  if (posix.isAbsolute(path) || win32.isAbsolute(path) || cwd === null) return path;
  return win32.isAbsolute(cwd) && !cwd.startsWith('/') ? win32.join(cwd, path) : posix.join(cwd, path);
}

/**
 * The calls one OpenCode tool part stands for. A patch names every file it touches;
 * an MCP tool is `<server>_<tool>`, told apart by the configured server names.
 */
export function callsOfTool(
  name: string,
  input: Record<string, unknown>,
  base: { readonly cwd: string | null; readonly session: string; readonly at?: number; readonly id: string | null },
  servers: readonly string[]
): OpenCodeCall[] {
  if (name === 'shell' || name === 'bash') {
    const command = str(input['command']);
    return command === null ? [] : [{ kind: 'command', command, ...base }];
  }
  const fileTool = FILE_TOOLS[name];
  if (fileTool !== undefined) {
    const path = str(input['path']) ?? str(input['filePath']);
    return path === null ? [] : [{ kind: 'file', tool: fileTool, path: against(path, base.cwd), ...base }];
  }
  if (name === 'patch' || name === 'apply_patch') {
    const patch = str(input['patchText']) ?? '';
    const paths = [...new Set([...patch.matchAll(PATCH_TARGET)].map((m) => against(m[1]!.trim(), base.cwd)))];
    return paths.map((path) => ({ kind: 'file', tool: 'Edit', path, ...base }));
  }
  const server = [...servers].sort((a, b) => b.length - a.length).find((s) => name.startsWith(`${s}_`) && name.length > s.length + 1);
  if (server === undefined) return [];
  const { cwd: _cwd, ...rest } = base;
  return [{ kind: 'mcp', tool: `mcp__${server}__${name.slice(server.length + 1)}`, ...rest }];
}

function tables(db: Database): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.map((row) => String(record(row)['name'])));
}

interface Collector {
  readonly calls: OpenCodeCall[];
  readonly skillUses: OpenCodeSkillUse[];
  readonly turns: OpenCodeTurn[];
  readonly servers: readonly string[];
}

/** One tool part, in either line's shape (2.x `{name, state}`, 1.x `{tool, callID, state}`). */
function addTool(part: Record<string, unknown>, session: string, cwd: string | null, at: number | undefined, into: Collector): void {
  const name = str(part['name']) ?? str(part['tool']);
  if (name === null) return;
  const input = record(record(part['state'])['input']);
  const id = str(part['id']) ?? str(part['callID']);
  const base = { cwd, session, id, ...(at === undefined ? {} : { at }) };
  if (name === 'skill') {
    const skill = str(input['id']) ?? str(input['name']);
    if (skill !== null) into.skillUses.push({ name: skill, id, cwd, ...(at === undefined ? {} : { at }) });
    return;
  }
  into.calls.push(...callsOfTool(name, input, base, into.servers));
}

function billed(tokens: unknown): boolean {
  const t = record(tokens);
  const n = (v: unknown): number => (typeof v === 'number' ? v : 0);
  const cache = record(t['cache']);
  return n(t['input']) + n(cache['read']) + n(cache['write']) > 0;
}

function readV2(db: Database, since: number, into: Collector, hasParts: boolean): number {
  const sessions = db
    .prepare('SELECT id, directory FROM session_v2 WHERE time_updated >= ?')
    .all(since)
    .map((row) => record(row));
  const parts = hasParts
    ? db.prepare('SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal')
    : null;
  const messages = db.prepare(
    "SELECT id, data, time_created FROM session_message WHERE session_id = ? AND type = 'assistant' AND time_created >= ? ORDER BY seq"
  );
  for (const session of sessions) {
    const id = String(session['id']);
    const cwd = str(session['directory']);
    for (const raw of messages.all(id, since)) {
      const row = record(raw);
      const at = typeof row['time_created'] === 'number' ? (row['time_created'] as number) : undefined;
      const data = json(row['data']);
      if (billed(data['tokens'])) into.turns.push({ id: str(row['id']), cwd, ...(at === undefined ? {} : { at }) });
      const inline = Array.isArray(data['content']) ? (data['content'] as unknown[]) : [];
      const stored = inline.length > 0 || parts === null ? inline : parts.all(row['id']).map((p) => json(record(p)['data']));
      for (const part of stored) {
        const p = record(part);
        if (p['type'] === 'tool') addTool(p, id, cwd, at, into);
      }
    }
  }
  return sessions.length;
}

function readV1(db: Database, since: number, into: Collector): number {
  const sessions = db
    .prepare('SELECT id, directory FROM session WHERE time_updated >= ?')
    .all(since)
    .map((row) => record(row));
  const messages = db.prepare('SELECT id, data, time_created FROM message WHERE session_id = ? AND time_created >= ?');
  const parts = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY id');
  for (const session of sessions) {
    const id = String(session['id']);
    const cwd = str(session['directory']);
    for (const raw of messages.all(id, since)) {
      const row = record(raw);
      const data = json(row['data']);
      if (data['role'] !== 'assistant') continue;
      const at = typeof row['time_created'] === 'number' ? (row['time_created'] as number) : undefined;
      if (billed(data['tokens'])) into.turns.push({ id: str(row['id']), cwd, ...(at === undefined ? {} : { at }) });
      for (const part of parts.all(row['id'])) {
        const p = json(record(part)['data']);
        if (p['type'] === 'tool') addTool(p, id, cwd, at, into);
      }
    }
  }
  return sessions.length;
}

/** Runs `opencode` with `args` in the folder `cwd`: its output, or `null` when it did not run or failed. */
export type OpenCodeRunner = (args: readonly string[], cwd: string) => Promise<string | null>;

export interface OpenCodeReadOptions {
  /**
   * Folders to ask OpenCode itself about when this Node has no `node:sqlite`:
   * `opencode session list` answers for the project of the folder it runs in.
   */
  readonly folders?: readonly string[];
  /** How `opencode` is run (`runOpenCode`); a test passes its own. */
  readonly run?: OpenCodeRunner;
  /** False makes the read act as on a Node without `node:sqlite`. For the tests. */
  readonly sqlite?: boolean;
}

/** The longest one `opencode` run may take: it starts OpenCode's own server first. */
const OPENCODE_RUN_MS = 30_000;

/** `opencode` on the PATH, run without a shell except where npm's `.cmd` shim needs one (Windows). */
export const runOpenCode: OpenCodeRunner = (args, cwd) =>
  new Promise((resolve) => {
    execFile(
      'opencode',
      [...args],
      { cwd, timeout: OPENCODE_RUN_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, shell: process.platform === 'win32' },
      (error, stdout) => resolve(error === null ? String(stdout) : null)
    );
  });

/** A session id as OpenCode writes it: safe to hand back to it as an argument, through a shell too. */
const SESSION_ID = /^[\w-]{1,200}$/;

/** The most folders the fallback asks OpenCode about in one read: each ask runs OpenCode. */
export const MAX_CLI_FOLDERS = 20;

/** A time as OpenCode exports it: epoch ms, or an ISO date. */
function epoch(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** `raw` parsed as JSON, or `null`. */
function parsedJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * One exported session's calls, skill uses and turns, in either line's shape: 2.x
 * `{info: {id, location: {directory}}, messages: [{type, time: {created}, content}]}`,
 * 1.x `{info: {id, directory}, messages: [{info: {role, time}, parts}]}`.
 */
function addExport(data: Record<string, unknown>, fallbackId: string, since: number, into: Collector): void {
  const info = record(data['info']);
  const session = str(info['id']) ?? fallbackId;
  const cwd = str(record(info['location'])['directory']) ?? str(info['directory']);
  for (const raw of Array.isArray(data['messages']) ? (data['messages'] as unknown[]) : []) {
    const message = record(raw);
    const v1 = record(message['info']);
    if (message['type'] !== 'assistant' && v1['role'] !== 'assistant') continue;
    const at = epoch(record(message['time'])['created']) ?? epoch(record(v1['time'])['created']);
    if (at !== undefined && at < since) continue;
    if (billed(message['tokens'] ?? v1['tokens'])) {
      into.turns.push({ id: str(message['id']) ?? str(v1['id']), cwd, ...(at === undefined ? {} : { at }) });
    }
    const parts = Array.isArray(message['content']) ? message['content'] : Array.isArray(message['parts']) ? message['parts'] : [];
    for (const part of parts as unknown[]) {
      const p = record(part);
      if (p['type'] === 'tool') addTool(p, session, cwd, at, into);
    }
  }
}

/**
 * The fallback for a Node without `node:sqlite`: OpenCode's own CLI lists each folder's
 * sessions (`opencode session list --format json`: the top-level sessions of that
 * folder's project, the newest 100) and exports each one updated since `since`
 * (`opencode session export <id>`; 1.x: `opencode export <id>`). A subagent's session
 * is not listed, so its calls are not read. `null` when OpenCode answered for no folder.
 */
async function readThroughCli(
  folders: readonly string[],
  since: number,
  servers: readonly string[],
  run: OpenCodeRunner
): Promise<OpenCodeHistory | null> {
  const into: Collector = { calls: [], skillUses: [], turns: [], servers };
  const seen = new Set<string>();
  let answered = false;
  let sessions = 0;
  for (const folder of [...new Set(folders)].slice(0, MAX_CLI_FOLDERS)) {
    const list = parsedJson(await run(['session', 'list', '--format', 'json'], folder));
    if (!Array.isArray(list)) continue;
    answered = true;
    for (const row of list) {
      const entry = record(row);
      const id = str(entry['id']);
      if (id === null || !SESSION_ID.test(id) || seen.has(id)) continue;
      const updated = epoch(entry['updated']) ?? epoch(record(entry['time'])['updated']);
      if (updated !== undefined && updated < since) continue;
      seen.add(id);
      const exported = parsedJson((await run(['session', 'export', id], folder)) ?? (await run(['export', id], folder)));
      if (exported === null || typeof exported !== 'object' || Array.isArray(exported)) continue;
      sessions += 1;
      addExport(exported as Record<string, unknown>, id, since, into);
    }
  }
  return answered ? { calls: into.calls, skillUses: into.skillUses, turns: into.turns, sessions } : null;
}

/**
 * Every tool call, skill use and turn OpenCode recorded since `since` (epoch ms).
 * `servers` are the MCP server names in its config, to tell `github_create_issue`
 * (an MCP tool) from a built-in one. On a Node without `node:sqlite`, OpenCode itself
 * is asked about `options.folders` (`readThroughCli`). Never throws.
 */
export async function readOpenCodeHistory(
  dbFile: string,
  since: number,
  servers: readonly string[] = [],
  options: OpenCodeReadOptions = {}
): Promise<OpenCodeHistory> {
  if (dbFile === ':memory:' || !existsSync(dbFile)) return { ...EMPTY, unavailable: 'no-db' };
  const Ctor = options.sqlite === false ? null : await sqlite();
  if (Ctor === null) {
    const folders = options.folders ?? [];
    const viaCli = folders.length === 0 ? null : await readThroughCli(folders, since, servers, options.run ?? runOpenCode);
    return viaCli ?? { ...EMPTY, unavailable: 'no-sqlite' };
  }
  let db: Database;
  try {
    db = new Ctor(dbFile, { readOnly: true });
  } catch {
    return { ...EMPTY, unavailable: 'unreadable' };
  }
  const into: Collector = { calls: [], skillUses: [], turns: [], servers };
  try {
    const names = tables(db);
    let sessions = 0;
    if (names.has('session_v2') && names.has('session_message')) {
      sessions += readV2(db, since, into, names.has('session_part'));
    } else if (names.has('session') && names.has('message') && names.has('part')) {
      sessions += readV1(db, since, into);
    }
    return { calls: into.calls, skillUses: into.skillUses, turns: into.turns, sessions };
  } catch {
    // A layout this reader does not know (a newer OpenCode): said, not guessed at.
    return { ...EMPTY, unavailable: 'unreadable' };
  } finally {
    db.close();
  }
}
