// The tool calls this machine's agents already made, read off the agents' own
// transcripts, so a rule can be tested against last month's commands before it
// is switched to block. Claude Code, Codex and Cursor each write every tool
// call to a local JSONL file.
//
// Nothing here leaves the machine; `harbor guardrail test --share` sends two
// integers and a rule id. The formats are undocumented: a line that cannot be
// parsed is not counted, never an error, and the reader reports how many files
// it read per vendor, so a zero reads as "nothing read", not "nothing matched".

import { createReadStream, type Dirent } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { readOpenCodeHistory } from './opencode-sessions.js';
import { resolveGeminiPaths } from './providers/gemini-paths.js';
import { resolveOpenCodePaths } from './providers/opencode-paths.js';

/** OpenCode keeps no transcript files: its calls are read from its database (`opencode-sessions.ts`). */
export type TranscriptVendor = 'claude' | 'codex' | 'cursor' | 'gemini' | 'opencode';

/** One tool call an agent made, in the three shapes a guardrail family can match. */
export type PastCall =
  | {
      readonly kind: 'command';
      readonly command: string;
      readonly cwd: string | null;
      readonly session: string;
      readonly vendor: TranscriptVendor;
      /** When it ran, where the vendor stamps lines (Cursor does not). */
      readonly at?: number;
      /** The git branch the session was on, where the vendor records it (Claude Code, Codex). */
      readonly branch?: string;
    }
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
  /** Gemini CLI's `tmp` folder (`<slug>/chats/*.jsonl`). Absent (a test's own roots): Gemini is not read. */
  readonly gemini?: string;
  /** OpenCode's session database. Absent (a test's own roots): OpenCode is not read. */
  readonly opencodeDb?: string;
  /**
   * The folders to ask `opencode session list` about when this Node has no `node:sqlite`
   * (`readOpenCodeHistory`). Absent: that fallback reads nothing.
   */
  readonly opencodeFolders?: readonly string[];
  /** OpenCode's MCP server names, to tell `github_create_issue` from a built-in tool. */
  readonly opencodeServers?: readonly string[];
}

/** Where each agent keeps its transcripts, honouring the same overrides the agents do. */
export function transcriptRoots(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): TranscriptRoots {
  const claudeDir = env['CLAUDE_CONFIG_DIR']?.trim() ? env['CLAUDE_CONFIG_DIR'] : join(home, '.claude');
  const codexDir = env['CODEX_HOME']?.trim() ? env['CODEX_HOME'] : join(home, '.codex');
  return {
    claude: join(claudeDir as string, 'projects'),
    codex: join(codexDir as string, 'sessions'),
    cursor: join(home, '.cursor', 'projects'),
    gemini: resolveGeminiPaths(home, env).tmpDir,
    opencodeDb: resolveOpenCodePaths(home, env).dbFile,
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

/**
 * A file's lines, read in large chunks and split here: `readline` costs more than the
 * parse on a transcript of a few hundred megabytes. A line split across chunks is
 * joined once, so a very long line costs no more than its length.
 */
export async function* lines(path: string): AsyncGenerator<string> {
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 1024 * 1024 });
  const pending: string[] = [];
  const line = (text: string): string => (text.endsWith('\r') ? text.slice(0, -1) : text);
  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      let start = 0;
      let end = chunk.indexOf('\n');
      while (end !== -1) {
        const piece = chunk.slice(start, end);
        if (pending.length > 0) {
          pending.push(piece);
          yield line(pending.join(''));
          pending.length = 0;
        } else {
          yield line(piece);
        }
        start = end + 1;
        end = chunk.indexOf('\n', start);
      }
      if (start < chunk.length) pending.push(chunk.slice(start));
    }
    if (pending.length > 0) yield line(pending.join(''));
  } finally {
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

/**
 * One call as a transcript file holds it, before the window and the de-duplication.
 * `id` is the vendor's call id, the same in every file a resumed or forked session
 * copied its history into.
 */
export interface FileCall {
  readonly call: PastCall;
  readonly id: string | null;
}

/** The tool calls in one Claude Code or Cursor `message.content` array. */
function contentCalls(
  content: unknown,
  base: { readonly cwd: string | null; readonly session: string; readonly vendor: TranscriptVendor },
  at?: number,
  branch?: string
): FileCall[] {
  if (!Array.isArray(content)) return [];
  const out: FileCall[] = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b['type'] !== 'tool_use') continue;
    const id = str(b['id']);
    const name = str(b['name']);
    const input = (b['input'] ?? {}) as Record<string, unknown>;
    if (name === null) continue;
    if (name === 'Bash' || name === 'Shell') {
      const command = commandOf(input['command']);
      if (command === null) continue;
      out.push({
        call: { kind: 'command', command, ...base, ...(at === undefined ? {} : { at }), ...(branch === undefined ? {} : { branch }) },
        id,
      });
    } else if (FILE_TOOLS.has(name)) {
      const path = str(input['file_path']) ?? str(input['notebook_path']);
      if (path !== null) out.push({ call: { kind: 'file', tool: name, path, ...base }, id });
    } else if (name.startsWith('mcp__')) {
      out.push({
        call: { kind: 'mcp', tool: name, session: base.session, vendor: base.vendor, ...(at === undefined ? {} : { at }) },
        id,
      });
    }
  }
  return out;
}

/**
 * Claude Code: `<projects>/<repo-slug>/<session>.jsonl`, and a subagent's transcript one
 * level deeper. Each assistant line carries its own `timestamp`, `cwd` and `sessionId`.
 */
async function* claudeFileCalls(file: string, filter: HistoryFilter): AsyncGenerator<FileCall> {
  for await (const line of lines(file)) {
    if (!line.includes('"tool_use"')) continue;
    if (filter.needle !== undefined && !line.includes(filter.needle)) continue;
    const row = parse(line);
    if (row === null || row['type'] !== 'assistant') continue;
    const at = Date.parse(str(row['timestamp']) ?? '');
    const message = (row['message'] ?? {}) as Record<string, unknown>;
    const base = { cwd: str(row['cwd']), session: str(row['sessionId']) ?? file, vendor: 'claude' as const };
    const branch = str(row['gitBranch']) ?? undefined;
    yield* contentCalls(message['content'], base, Number.isFinite(at) ? at : undefined, branch);
  }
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
async function* codexFileCalls(file: string, filter: HistoryFilter): AsyncGenerator<FileCall> {
  let cwd: string | null = null;
  let session = file;
  let branch: string | undefined;
  for await (const line of lines(file)) {
    // The session's own line carries its cwd and id, so it passes any filter.
    if (filter.needle !== undefined && !line.includes(filter.needle) && !line.includes('"session_meta"')) continue;
    const row = parse(line);
    if (row === null) continue;
    const payload = (row['payload'] ?? {}) as Record<string, unknown>;
    if (row['type'] === 'session_meta') {
      cwd = cwd ?? str(payload['cwd']);
      session = str(payload['id']) ?? session;
      const git = payload['git'];
      if (git !== null && typeof git === 'object') branch = str((git as Record<string, unknown>)['branch']) ?? branch;
      continue;
    }
    if (row['type'] !== 'response_item') continue;
    const parsedAt = Date.parse(str(row['timestamp']) ?? '');
    const at = Number.isFinite(parsedAt) ? parsedAt : undefined;
    const id = str(payload['call_id']) ?? str(payload['id']);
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
      yield { call: { kind: 'mcp', tool: name, session, vendor: 'codex', ...(at === undefined ? {} : { at }) }, id };
      continue;
    }
    // One code-mode call can run several commands under one id; each gets its own.
    for (const [index, f] of found.entries()) {
      if (f.command === null) continue;
      yield {
        call: {
          kind: 'command',
          command: f.command,
          cwd: f.cwd ?? cwd,
          session,
          vendor: 'codex',
          ...(at === undefined ? {} : { at }),
          ...(branch === undefined ? {} : { branch }),
        },
        id: id === null ? null : index === 0 ? id : `${id}#${index}`,
      };
    }
  }
}

/**
 * Cursor: `<projects>/<slug>/agent-transcripts/<id>/<id>.jsonl`, lines shaped like Claude
 * Code's but with no timestamp and no cwd, so the window is the file's own mtime.
 */
async function* cursorFileCalls(file: string, filter: HistoryFilter): AsyncGenerator<FileCall> {
  for await (const line of lines(file)) {
    if (!line.includes('"tool_use"')) continue;
    if (filter.needle !== undefined && !line.includes(filter.needle)) continue;
    const row = parse(line);
    if (row === null || row['role'] !== 'assistant') continue;
    const message = (row['message'] ?? {}) as Record<string, unknown>;
    yield* contentCalls(message['content'], { cwd: null, session: file, vendor: 'cursor' });
  }
}

/**
 * A Gemini chat file's messages as Gemini itself loads them (`loadConversationRecord`,
 * Gemini CLI 0.40): a line with an `id` is a message, written again whole under the same
 * `id` each time it grows, the newest copy kept in the place of the first; `{"$rewindTo":
 * id}` drops that message and every one after it (all of them when the id is unknown);
 * `{"$set": {...}}` and the first line (`sessionId`, `projectHash`) are the session's
 * metadata. A `$patch` line (later versions) merges into the message its `id` names.
 */
export async function geminiChat(path: string): Promise<{ metadata: Record<string, unknown>; messages: Record<string, unknown>[] }> {
  let metadata: Record<string, unknown> = {};
  const messages = new Map<string, Record<string, unknown>>();
  for await (const line of lines(path)) {
    if (line.trim() === '') continue;
    const row = parse(line);
    if (row === null) continue;
    const rewind = row['$rewindTo'];
    const set = row['$set'];
    const patch = row['$patch'];
    if (typeof rewind === 'string') {
      if (!messages.has(rewind)) {
        messages.clear();
        continue;
      }
      let found = false;
      for (const id of [...messages.keys()]) {
        if (id === rewind) found = true;
        if (found) messages.delete(id);
      }
    } else if (typeof row['id'] === 'string') {
      messages.set(row['id'], row);
    } else if (set !== null && typeof set === 'object' && !Array.isArray(set)) {
      metadata = { ...metadata, ...(set as Record<string, unknown>) };
    } else if (patch !== null && typeof patch === 'object' && !Array.isArray(patch)) {
      const changes = patch as Record<string, unknown>;
      const id = changes['id'];
      const known = typeof id === 'string' ? messages.get(id) : undefined;
      if (typeof id === 'string' && known !== undefined) messages.set(id, { ...known, ...changes });
    } else if (typeof row['sessionId'] === 'string') {
      metadata = { ...metadata, ...row };
    }
  }
  return { metadata, messages: [...messages.values()] };
}

/** A Gemini project folder's root: its `.project_root` file, else `projects.json`'s map, else `null`. */
async function geminiProjectRoot(slugDir: string, slug: string, projects: ReadonlyMap<string, string>): Promise<string | null> {
  try {
    const root = (await readFile(join(slugDir, '.project_root'), 'utf8')).trim();
    if (root !== '' && isAbsolute(root)) return root;
  } catch {
    // An older folder: `projects.json` names it.
  }
  return projects.get(slug) ?? null;
}

/** `projects.json` (`{"projects": {"/abs/path": "slug"}}`) read the other way round: slug to folder. */
async function geminiProjects(projectsFile: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const raw: unknown = JSON.parse(await readFile(projectsFile, 'utf8'));
    const projects = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>)['projects'] : null;
    if (projects !== null && typeof projects === 'object') {
      for (const [folder, slug] of Object.entries(projects as Record<string, unknown>)) {
        if (typeof slug === 'string') out.set(slug, folder);
      }
    }
  } catch {
    // No map: folders come from `.project_root` alone.
  }
  return out;
}

/** Gemini's built-in file tools, by the Claude Code tool a guardrail matches. */
const GEMINI_FILE_TOOLS: Readonly<Record<string, string>> = { write_file: 'Write', replace: 'Edit' };

/** One Gemini tool call, in Claude Code's terms. `null` for a call no family matches. */
export function geminiCall(
  name: string,
  args: Record<string, unknown>,
  base: { readonly cwd: string | null; readonly session: string; readonly at?: number }
): PastCall | null {
  const against = (path: string): string => (isAbsolute(path) || base.cwd === null ? path : join(base.cwd, path));
  const at = base.at === undefined ? {} : { at: base.at };
  if (name === 'run_shell_command') {
    const command = commandOf(args['command']);
    if (command === null) return null;
    const dir = str(args['dir_path']) ?? str(args['directory']);
    return { kind: 'command', command, cwd: dir === null ? base.cwd : against(dir), session: base.session, vendor: 'gemini', ...at };
  }
  const tool = GEMINI_FILE_TOOLS[name];
  if (tool !== undefined) {
    const path = str(args['file_path']) ?? str(args['absolute_path']);
    return path === null ? null : { kind: 'file', tool, path: against(path), cwd: base.cwd, session: base.session, vendor: 'gemini' };
  }
  // `mcp_<server>_<tool>` (`generateValidName`); a server with `_` in its name splits wrong, as in the hooks.
  const mcp = /^mcp_([^_]+)_(.+)$/.exec(name);
  return mcp === null ? null : { kind: 'mcp', tool: `mcp__${mcp[1]}__${mcp[2]}`, session: base.session, vendor: 'gemini', ...at };
}

/** The folder a Gemini chat worked in: the metadata's first `directories` entry, else its project's root. */
function geminiCwd(metadata: Record<string, unknown>, root: string | null): string | null {
  const dirs = metadata['directories'];
  const first = Array.isArray(dirs) ? str(dirs[0]) : null;
  return first !== null && isAbsolute(first) ? first : root;
}

/** One Gemini model message's tool calls, each with its name, arguments and id. */
function geminiToolCalls(message: Record<string, unknown>): Array<{ name: string; args: Record<string, unknown>; id: string | null }> {
  if (message['type'] !== 'gemini' || !Array.isArray(message['toolCalls'])) return [];
  const out: Array<{ name: string; args: Record<string, unknown>; id: string | null }> = [];
  for (const raw of message['toolCalls'] as unknown[]) {
    if (raw === null || typeof raw !== 'object') continue;
    const call = raw as Record<string, unknown>;
    const name = str(call['name']);
    if (name === null) continue;
    const args = call['args'] !== null && typeof call['args'] === 'object' ? (call['args'] as Record<string, unknown>) : {};
    out.push({ name, args, id: str(call['id']) });
  }
  return out;
}

/** When a Gemini message was written, or `undefined`. */
function geminiAt(message: Record<string, unknown>): number | undefined {
  const parsed = Date.parse(str(message['timestamp']) ?? '');
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Gemini CLI: `<tmp>/<slug>/chats/session-*.jsonl`, a subagent's one folder deeper. Each
 * model message carries its `toolCalls` (`{id, name, args}`); the chat is replayed first,
 * so a call Gemini rewound out of the session is not counted.
 */
async function* geminiFileCalls(file: string, root: string | null): AsyncGenerator<FileCall> {
  const chat = await geminiChat(file);
  const session = str(chat.metadata['sessionId']) ?? file;
  const cwd = geminiCwd(chat.metadata, root);
  for (const message of chat.messages) {
    const at = geminiAt(message);
    for (const call of geminiToolCalls(message)) {
      const found = geminiCall(call.name, call.args, { cwd, session, ...(at === undefined ? {} : { at }) });
      if (found !== null) yield { call: found, id: call.id };
    }
  }
}

/** Each skill Gemini activated (`activate_skill`, `{name}`), with the folder the chat worked in. */
export async function geminiSkillUses(file: string, root: string | null): Promise<SkillUseEvent[]> {
  const chat = await geminiChat(file);
  const cwd = geminiCwd(chat.metadata, root);
  const out: SkillUseEvent[] = [];
  for (const message of chat.messages) {
    const at = geminiAt(message);
    for (const call of geminiToolCalls(message)) {
      if (call.name !== 'activate_skill') continue;
      const name = str(call.args['name']);
      if (name !== null && SKILL_NAME.test(name)) out.push({ name, ...(at === undefined ? {} : { at }), id: call.id, cwd });
    }
  }
  return out;
}

export interface TranscriptFile {
  readonly vendor: TranscriptVendor;
  readonly path: string;
  /** Gemini: the folder its project folder stands for (`.project_root`), when known. */
  readonly root?: string | null;
}

/** One time Claude Code used a skill: a `Skill` tool call, or the person typing `/name`. */
export interface SkillUseEvent {
  /** As written: `pdf`, or `plugin:skill`. */
  readonly name: string;
  readonly at?: number;
  /** The tool call's or the message's id, so a resumed session's copy counts once. */
  readonly id: string | null;
  /** The folder the session worked in, so a repo's own skill counts only its repo's uses. */
  readonly cwd: string | null;
}

/** A skill or command name as Claude Code writes it: letters, digits, `-`, `_`, `.` and one `:`. */
const SKILL_NAME = /^[\w.-]{1,100}(?::[\w.-]{1,100})?$/;
const TYPED_COMMAND = /<command-name>\/?([^<\s]{1,201})<\/command-name>/;

/** The text of a user message, whether Claude Code wrote it as a string or as text blocks. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block !== null && typeof block === 'object' && typeof (block as Record<string, unknown>)['text'] === 'string' ? ((block as Record<string, unknown>)['text'] as string) : ''))
    .join('\n');
}

/**
 * Every skill use in one Claude Code transcript: each `Skill` tool call (its input's
 * `skill`; the older `SlashCommand` tool's `command`), and each `/name` the person typed
 * (the `<command-name>` Claude Code writes in the message).
 */
export async function* claudeSkillUses(path: string): AsyncGenerator<SkillUseEvent> {
  for await (const event of claudeUseEvents(path, false)) if (event.kind === 'skill') yield event.use;
}

/**
 * One billed reply of the model in a Claude Code transcript: a turn, which carries the
 * whole prompt (the skill list with it) once.
 */
export interface TurnEvent {
  readonly at?: number;
  /** The reply's message id, so a resumed or forked session's copy counts once. */
  readonly id: string | null;
  readonly cwd: string | null;
}

/** The input a reply was billed for: its fresh input, cache writes and cache reads. */
function billedInput(usage: unknown): number {
  if (usage === null || typeof usage !== 'object') return 0;
  const row = usage as Record<string, unknown>;
  const count = (key: string): number => (typeof row[key] === 'number' ? (row[key] as number) : 0);
  return count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
}

/**
 * The skill uses and the turns of one Claude Code transcript, read in one pass.
 *
 * A turn is counted the way context-tax counts one (`src/evidence/scan.ts` there): an
 * assistant reply with billed input, once per message id, since Claude Code writes one
 * line per content block and each repeats the reply's usage.
 */
export async function claudeTranscriptUse(path: string): Promise<{ skillUses: SkillUseEvent[]; turns: TurnEvent[] }> {
  const skillUses: SkillUseEvent[] = [];
  const turns: TurnEvent[] = [];
  for await (const event of claudeUseEvents(path, true)) {
    if (event.kind === 'skill') skillUses.push(event.use);
    else turns.push(event.turn);
  }
  return { skillUses, turns };
}

type UseEvent = { kind: 'skill'; use: SkillUseEvent } | { kind: 'turn'; turn: TurnEvent };

async function* claudeUseEvents(path: string, withTurns: boolean): AsyncGenerator<UseEvent> {
  const billed = new Set<string>();
  for await (const line of lines(path)) {
    const typed = line.includes('<command-name>');
    const skill = typed || line.includes('"Skill"') || line.includes('"SlashCommand"');
    const reply = withTurns && line.includes('"assistant"') && line.includes('"usage"');
    if (!skill && !reply) continue;
    const row = parse(line);
    if (row === null) continue;
    const parsedAt = Date.parse(str(row['timestamp']) ?? '');
    const at = Number.isFinite(parsedAt) ? { at: parsedAt } : {};
    const message = (row['message'] ?? {}) as Record<string, unknown>;
    if (reply && row['type'] === 'assistant' && billedInput(message['usage']) > 0) {
      const id = str(message['id']);
      if (id === null || !billed.has(id)) {
        if (id !== null) billed.add(id);
        yield { kind: 'turn', turn: { ...at, id, cwd: str(row['cwd']) } };
      }
    }
    if (!skill) continue;
    if (row['type'] === 'user' && typed) {
      const name = TYPED_COMMAND.exec(messageText(message['content']))?.[1];
      if (name !== undefined && SKILL_NAME.test(name)) yield { kind: 'skill', use: { name, ...at, id: str(row['uuid']), cwd: str(row['cwd']) } };
      continue;
    }
    if (row['type'] !== 'assistant' || !Array.isArray(message['content'])) continue;
    for (const block of message['content'] as unknown[]) {
      if (block === null || typeof block !== 'object') continue;
      const use = block as Record<string, unknown>;
      if (use['type'] !== 'tool_use') continue;
      const input = (use['input'] ?? {}) as Record<string, unknown>;
      const raw =
        use['name'] === 'Skill' ? str(input['skill']) : use['name'] === 'SlashCommand' ? (str(input['command'])?.split(/\s/)[0] ?? null) : null;
      const name = raw?.replace(/^\//, '');
      if (name !== undefined && SKILL_NAME.test(name)) {
        yield { kind: 'skill', use: { name, ...at, id: str(use['id']), cwd: str(row['cwd']) } };
      }
    }
  }
}

/** Every transcript file modified at or after `since`: Claude Code's, then Codex's, then Cursor's. */
export async function transcriptFiles(roots: TranscriptRoots, since: number): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  for (const path of await jsonlFiles(roots.claude, 3, since)) out.push({ vendor: 'claude', path });
  for (const path of await jsonlFiles(roots.codex, 4, since)) out.push({ vendor: 'codex', path });
  let projects: Dirent[];
  try {
    projects = await readdir(roots.cursor, { withFileTypes: true });
  } catch {
    projects = [];
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    for (const path of await jsonlFiles(join(roots.cursor, project.name, 'agent-transcripts'), 2, since)) {
      out.push({ vendor: 'cursor', path });
    }
  }
  if (roots.gemini !== undefined) out.push(...(await geminiChatFiles(roots.gemini, since)));
  return out;
}

/** Every Gemini chat modified at or after `since`, each with its project's folder. */
async function geminiChatFiles(tmpDir: string, since: number): Promise<TranscriptFile[]> {
  let slugs: Dirent[];
  try {
    slugs = await readdir(tmpDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: TranscriptFile[] = [];
  let map: Map<string, string> | null = null;
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    const dir = join(tmpDir, slug.name);
    const chats = await jsonlFiles(join(dir, 'chats'), 1, since);
    if (chats.length === 0) continue;
    map ??= await geminiProjects(join(tmpDir, '..', 'projects.json'));
    const root = await geminiProjectRoot(dir, slug.name, map);
    for (const path of chats) out.push({ vendor: 'gemini', path, root });
  }
  return out;
}

/**
 * Every call one transcript file records, whatever its time and whether another file
 * holds it too: the window and the de-duplication are `keepCall`'s.
 */
export function callsInFile(file: TranscriptFile, filter: HistoryFilter = {}): AsyncGenerator<FileCall> {
  if (file.vendor === 'claude') return claudeFileCalls(file.path, filter);
  if (file.vendor === 'codex') return codexFileCalls(file.path, filter);
  // A Gemini chat is replayed whole (a rewind can drop any line), so `filter` is not used.
  if (file.vendor === 'gemini') return geminiFileCalls(file.path, file.root ?? null);
  return cursorFileCalls(file.path, filter);
}

/** A call is kept when it is inside the window and no earlier file held it; `seen` carries the ids across files. */
export function keepCall(found: FileCall, since: number, seen: Set<string>): boolean {
  const at = found.call.kind === 'file' ? undefined : found.call.at;
  if (at !== undefined && at < since) return false;
  if (found.id !== null) {
    if (seen.has(found.id)) return false;
    seen.add(found.id);
  }
  return true;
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
  const files = { claude: 0, codex: 0, cursor: 0, gemini: 0, opencode: 0 };
  for (const file of await transcriptFiles(roots, since)) {
    files[file.vendor] += 1;
    for await (const found of callsInFile(file, filter)) {
      if (keepCall(found, since, seen)) sink(found.call);
    }
  }
  // OpenCode: sessions in its database, counted per session as the others count files.
  // `filter` narrows raw transcript lines and has no meaning for rows; every call is handed on.
  if (roots.opencodeDb !== undefined) {
    const history = await readOpenCodeHistory(roots.opencodeDb, since, roots.opencodeServers ?? [], {
      folders: roots.opencodeFolders ?? [],
    });
    files.opencode = history.sessions;
    for (const { id, ...call } of history.calls) {
      const past: PastCall = { ...call, vendor: 'opencode' };
      if (keepCall({ call: past, id }, since, seen)) sink(past);
    }
  }
  return { files };
}
