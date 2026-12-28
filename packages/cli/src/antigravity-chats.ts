// Antigravity CLI's (`agy`) own chats, for `harbor threads` and `harbor thread`.
//
// Harbor has no hooks in Antigravity yet, so no snapshot names its chats; Antigravity's
// own records do (agy 1.5.31, `~/.gemini/antigravity-cli/`):
// - `conversation_summaries.db`, a SQLite table `conversation_summaries` with one row per
//   chat: `conversation_id`, `preview` (the first message; `title` stays empty for a CLI
//   chat), `last_modified_time` and `workspace_uris` (a JSON list of `file://` folders).
//   It also lists chats of the Antigravity editor, which the CLI cannot open: a chat is
//   only listed when `conversations/<id>.db`, the CLI's own copy, is there. A subagent
//   the agent started has a row (and a copy) of its own, with no preview and its chat's
//   id in `parent_conversation_id`: it is part of that chat, not a chat in the list.
// - `conversations/<id>.db` keeps each step as protobuf, which Harbor does not parse.
//   The words are read the documented way instead: Antigravity's ACP server (`agy acp`,
//   Agent Client Protocol) replays a chat on `session/load` as `session/update`
//   notifications, `user_message_chunk` and `agent_message_chunk` (`messageId` per
//   reply), then answers the request.
//
// Reads only: the database is opened read-only, and `session/load` changes nothing.

import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentChatEntry, AgentThread } from './commands/thread-agents.js';
import { PRICES_AS_OF } from './model-prices.js';
import type { ThreadUsage } from './commands/thread-usage.js';
import { readOnlySqlite, type ReadOnlyDb } from './read-only-sqlite.js';

/** One Antigravity chat as its summaries table lists it. */
export interface AntigravityChat {
  readonly id: string;
  /** The folder it ran in, or null when the row names none. */
  readonly cwd: string | null;
  /** Its first message, or '' when the row has none. */
  readonly preview: string;
  /** ISO. */
  readonly at: string;
  /**
   * The end of what the agent last said ({@link lastReplyOf}), when it has answered: what a
   * Claude Code chat's snapshot keeps as `lastReply`. Left out before the first answer.
   */
  readonly reply?: string;
}

/** About the most characters of a reply a listed chat carries, as a Claude Code snapshot keeps. */
export const REPLY_MAX = 1500;

/**
 * The end of the agent's words in a chat's newest search chunk, or null when there are none.
 * Antigravity's search table (`conversations_fts`) keeps a chat's replies joined in chunks of
 * steps, with no mark where one reply ends, so the last {@link REPLY_MAX} characters stand
 * for the last reply, from the start of a line.
 */
export function lastReplyOf(agentBody: unknown): string | null {
  if (typeof agentBody !== 'string') return null;
  const text = agentBody.trim();
  if (text === '') return null;
  if (text.length <= REPLY_MAX) return text;
  const tail = text.slice(-REPLY_MAX);
  const line = tail.indexOf('\n');
  return (line >= 0 && line < tail.length - 1 ? tail.slice(line + 1) : tail).trim();
}

/** Antigravity CLI's own folder: `~/.gemini/antigravity-cli`. */
export function antigravityHome(home: string = homedir()): string {
  return join(home, '.gemini', 'antigravity-cli');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A chat id as Antigravity writes it: safe as a file name and an argument. */
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How long a read waits while Antigravity writes its summaries table. Without it a read
 * during agy's write failed at once with "database is locked", and the list came back
 * empty: every Antigravity chat left Threads, then came back on the next read (Roei,
 * 2026-12-15). agy's writes are short; this waits them out.
 */
export const BUSY_WAIT_MS = 3000;

/** The first folder of a row's `workspace_uris`, as a path, or null. */
export function folderOf(workspaceUris: unknown): string | null {
  if (typeof workspaceUris !== 'string') return null;
  let uris: unknown;
  try {
    uris = JSON.parse(workspaceUris);
  } catch {
    return null;
  }
  const first = Array.isArray(uris) ? uris.find((uri): uri is string => typeof uri === 'string' && uri.startsWith('file://')) : undefined;
  if (first === undefined) return null;
  try {
    return fileURLToPath(first);
  } catch {
    return null;
  }
}

/**
 * `2026-12-15 14:26:28.20526+00:00` (Go's time as SQLite keeps it) as ISO, or null. Go's
 * zero time (`0001-01-01 00:00:00+00:00`) is null too: agy keeps it for a chat with no
 * message yet (`agy` opened and closed, a subagent just starting).
 */
export function summaryTime(value: unknown): string | null {
  if (typeof value !== 'string' || value.startsWith('0001-01-01')) return null;
  const time = Date.parse(value.replace(' ', 'T'));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** True when a summaries row is a subagent's: it names the chat that started it. */
export function isSubagentRow(row: unknown): boolean {
  if (!isRecord(row)) return false;
  const parent = row['parent_conversation_id'];
  const depth = row['nesting_depth'];
  return (typeof parent === 'string' && parent !== '') || (typeof depth === 'number' && depth > 0);
}

/** One summaries row as a chat, or null when it is not one the CLI can open. */
export function chatOfRow(row: unknown, hasOwnCopy: (id: string) => boolean): AntigravityChat | null {
  if (!isRecord(row)) return null;
  const id = row['conversation_id'];
  if (typeof id !== 'string' || !CHAT_ID.test(id) || !hasOwnCopy(id)) return null;
  const at = summaryTime(row['last_modified_time']);
  if (at === null) return null;
  const preview = typeof row['preview'] === 'string' ? row['preview'].trim() : '';
  return { id, cwd: folderOf(row['workspace_uris']), preview, at };
}

/** The most chats one list reads: as many as `harbor threads` shows. */
const LIST_MAX = 200;

/**
 * This machine's temp folders. A chat run in one was a throwaway (a script's or a test's
 * scratch folder), not a project: listed, each made its own heading ("agy-cap.VrHG") in
 * Threads (Roei, 2026-12-15).
 */
export function tempRoots(): string[] {
  const roots = [tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
  try {
    // macOS gives `/var/folders/...` and the chat may name `/private/var/folders/...`.
    roots.push(realpathSync(tmpdir()));
  } catch {
    // A temp folder that does not resolve: the roots above still cover it.
  }
  return [...new Set(roots)];
}

/** True when `folder` is one of `roots` or inside one. */
export function inTempFolder(folder: string, roots: readonly string[] = tempRoots()): boolean {
  return roots.some((root) => folder === root || folder.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
}

/**
 * Each chat's last reply ({@link lastReplyOf}), by id, from the newest chunk of Antigravity's
 * search table. Without it, an Antigravity row never had a reply: the app writes a chat's
 * AI title only once it has one, so a Claude Code chat's title turned into a short name
 * after its first answer and an Antigravity chat's never did. Empty when this agy keeps no
 * such table: the chats are still listed, with no reply.
 */
function lastReplies(db: ReadOnlyDb): Map<string, string> {
  const replies = new Map<string, string>();
  try {
    // Chunk -1 is the chat's own line (its title and folder); the chunks of steps count from 0.
    const rows = db
      .prepare(
        'SELECT f.conversation_id AS id, f.agent_body AS body FROM conversations_fts f JOIN ' +
          '(SELECT conversation_id, MAX(chunk_index) AS newest FROM conversations_fts WHERE chunk_index >= 0 GROUP BY conversation_id) m ' +
          'ON f.conversation_id = m.conversation_id AND f.chunk_index = m.newest'
      )
      .all();
    for (const row of rows) {
      if (!isRecord(row) || typeof row['id'] !== 'string') continue;
      const reply = lastReplyOf(row['body']);
      if (reply !== null) replies.set(row['id'], reply);
    }
  } catch {
    // No search table in this agy, or one laid out otherwise: no replies, the list stands.
  }
  return replies;
}

/**
 * Antigravity's chats on this machine, newest first; `id` alone when given. The list leaves
 * out chats run in a temp folder (`scratch`, see {@link tempRoots}); one is still found by
 * its id. Empty when Antigravity never ran here, this Node has no `node:sqlite` (22.5 or
 * later), or the table is not one this reader knows. Never throws.
 */
export async function antigravityChats(
  home: string,
  id?: string,
  scratch: readonly string[] = tempRoots()
): Promise<AntigravityChat[]> {
  const file = join(home, 'conversation_summaries.db');
  if (!existsSync(file)) return [];
  if (id !== undefined && !CHAT_ID.test(id)) return [];
  const open = await readOnlySqlite();
  if (open === null) return [];
  let db: ReadOnlyDb;
  try {
    db = open(file, { timeout: BUSY_WAIT_MS });
  } catch {
    return [];
  }
  try {
    // A subagent's columns, where this agy has them (1.5.31 does).
    const known = new Set(
      db
        .prepare('PRAGMA table_info(conversation_summaries)')
        .all()
        .map((column) => (isRecord(column) ? column['name'] : undefined))
    );
    const columns = ['conversation_id', 'preview', 'last_modified_time', 'workspace_uris', 'parent_conversation_id', 'nesting_depth']
      .filter((column, index) => index < 4 || known.has(column))
      .join(', ');
    // Subagents are left out before the limit, so a busy chat's many never crowd chats out.
    const chatsOnly = known.has('parent_conversation_id') ? " WHERE parent_conversation_id = ''" : '';
    const rows =
      id === undefined
        ? db
            .prepare(`SELECT ${columns} FROM conversation_summaries${chatsOnly} ORDER BY last_modified_time DESC LIMIT ?`)
            .all(LIST_MAX * 2)
        : db.prepare(`SELECT ${columns} FROM conversation_summaries WHERE conversation_id = ?`).all(id);
    const hasOwnCopy = (each: string): boolean => existsSync(join(home, 'conversations', `${each}.db`));
    const chats = rows
      // Listed, a subagent was a second "Antigravity chat in <folder>" row beside its chat.
      .filter((row) => id !== undefined || !isSubagentRow(row))
      .map((row) => chatOfRow(row, hasOwnCopy))
      .filter((chat): chat is AntigravityChat => chat !== null)
      .filter((chat) => id !== undefined || chat.cwd === null || !inTempFolder(chat.cwd, scratch))
      .slice(0, LIST_MAX);
    const replies = lastReplies(db);
    return chats.map((chat) => {
      const reply = replies.get(chat.id);
      return reply === undefined ? chat : { ...chat, reply };
    });
  } catch {
    // A layout this reader does not know (a newer Antigravity): said as nothing, not guessed at.
    return [];
  } finally {
    db.close();
  }
}

/**
 * A replayed chat's `session/update` notifications as its messages, oldest first: each
 * of the person's chunks is one message, and the agent's chunks make one per
 * `messageId`. Of the other updates only the last `usage_update` is kept: how full the
 * chat's context is (`used` of `size` tokens), the chat's only usage Antigravity says.
 */
export function chatFromUpdates(updates: readonly unknown[]): AgentThread {
  const entries: { role: 'user' | 'agent'; text: string; key: string | null }[] = [];
  let context: { used: number; window: number } | null = null;
  for (const each of updates) {
    if (!isRecord(each)) continue;
    const kind = each['sessionUpdate'];
    if (kind === 'usage_update') {
      const used = each['used'];
      const size = each['size'];
      if (typeof used === 'number' && used >= 0 && typeof size === 'number' && size > 0) {
        context = { used: Math.round(used), window: Math.round(size) };
      }
      continue;
    }
    const role = kind === 'user_message_chunk' ? 'user' : kind === 'agent_message_chunk' ? 'agent' : null;
    if (role === null) continue;
    const content = each['content'];
    if (!isRecord(content) || content['type'] !== 'text' || typeof content['text'] !== 'string') continue;
    const key = role === 'agent' && typeof each['messageId'] === 'string' ? each['messageId'] : null;
    const last = entries[entries.length - 1];
    // A reply streams in chunks under one `messageId`. A person's message replays as one
    // chunk, and two of them in a row are two messages (one sent before the agent
    // answered the other): joined, they read as one with no break between them.
    if (role === 'agent' && last !== undefined && last.role === role && last.key === key) last.text += content['text'];
    else entries.push({ role, text: content['text'], key });
  }
  const chat: AgentChatEntry[] = entries
    .filter((entry) => entry.text.trim() !== '')
    .map((entry) => ({ role: entry.role, text: entry.text, at: null, images: [] }));
  return { entries: chat, usage: context === null ? null : contextOnly(context) };
}

/**
 * A chat's usage when all that is known is how full its context is. Antigravity records
 * no tokens per call, so the counts are 0 and no cost is guessed; it runs on the
 * person's Google plan.
 */
function contextOnly(context: { used: number; window: number }): ThreadUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    models: [],
    estimatedCostUsd: null,
    pricesAsOf: PRICES_AS_OF,
    turns: [],
    context: { ...context, model: null },
    billing: 'subscription',
    limits: null,
  };
}

/** What one replay gave: the updates, in order, or null when it failed. */
export type AcpReplay = (id: string, cwd: string) => Promise<unknown[] | null>;

/** How long a loaded chat waits for its `usage_update`, which Antigravity sends just after. */
const USAGE_WAIT_MS = 1500;

/** The longest a replay may take: `agy acp` starts Antigravity's own server first. */
const REPLAY_TIMEOUT_MS = 30_000;

/**
 * `agy` on the PATH, from absolute PATH folders only, as an absolute path: a relative
 * entry (such as `.`), or Windows' look in the current folder first, would run an `agy`
 * planted in the chat's repo. Null when there is none.
 */
export function agyOnPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const names = platform === 'win32' ? ['agy.exe'] : ['agy'];
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue;
    for (const file of names.map((name) => join(dir, name))) {
      try {
        accessSync(file, fsConstants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * `agy acp`, asked to replay chat `id` (`initialize`, then `session/load`): every
 * `session/update` it sent for that chat before it answered, or null when agy is not
 * there, refused, or took too long. The server is stopped once it answered. It runs in
 * the home folder, never the chat's repo: the chat's folder goes in `session/load` only.
 */
export const replayWithAcp: AcpReplay = (id, cwd) =>
  new Promise((resolve) => {
    const agy = agyOnPath();
    if (agy === null) {
      resolve(null);
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(agy, ['acp'], { cwd: homedir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const updates: unknown[] = [];
    let loaded = false;
    let settled = false;
    let usageTimer: ReturnType<typeof setTimeout> | null = null;
    const done = (value: unknown[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (usageTimer !== null) clearTimeout(usageTimer);
      child.stdin?.end();
      child.stdout?.destroy();
      child.kill('SIGTERM');
      resolve(value);
    };
    const timer = setTimeout(() => done(loaded ? updates : null), REPLAY_TIMEOUT_MS);
    const send = (message: Record<string, unknown>): void => {
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    const onMessage = (message: Record<string, unknown>): void => {
      // A request from agy (it has an id and a method): refused, so nothing waits on it.
      if (typeof message['method'] === 'string' && message['id'] !== undefined) {
        send({ id: message['id'], error: { code: -32601, message: 'Harbor only reads this chat.' } });
        return;
      }
      if (message['method'] === 'session/update') {
        const params = message['params'];
        if (!isRecord(params) || params['sessionId'] !== id) return;
        updates.push(params['update']);
        // How full the context is comes after the load's answer, as its last update.
        if (loaded && isRecord(params['update']) && params['update']['sessionUpdate'] === 'usage_update') done(updates);
        return;
      }
      if (message['id'] === 1) {
        if (message['error'] !== undefined) done(null);
        else send({ id: 2, method: 'session/load', params: { sessionId: id, cwd, mcpServers: [] } });
        return;
      }
      if (message['id'] === 2) {
        if (message['error'] !== undefined) {
          done(null);
          return;
        }
        // The chat is all here. Its usage follows the answer, so wait a moment for it;
        // without it the chat is read all the same.
        loaded = true;
        usageTimer = setTimeout(() => done(updates), USAGE_WAIT_MS);
      }
    };
    let pending = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      pending += chunk;
      const rows = pending.split('\n');
      pending = rows.pop() ?? '';
      for (const row of rows) {
        let message: unknown;
        try {
          message = JSON.parse(row);
        } catch {
          continue;
        }
        if (isRecord(message)) onMessage(message);
      }
    });
    child.on('error', () => done(loaded ? updates : null));
    child.on('close', () => done(loaded ? updates : null));
    send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  });

/**
 * Antigravity chat `id`, run in `cwd`, as its messages; null when it could not be
 * replayed. `replay` is how (`replayWithAcp`); a test passes its own.
 */
export async function readAntigravityChat(id: string, cwd: string, replay: AcpReplay = replayWithAcp): Promise<AgentThread | null> {
  if (!CHAT_ID.test(id)) return null;
  const updates = await replay(id, cwd).catch(() => null);
  return updates === null ? null : chatFromUpdates(updates);
}
