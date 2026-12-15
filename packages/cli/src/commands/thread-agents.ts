// `harbor thread` for GitHub Copilot CLI, Gemini CLI and OpenCode: each agent's own record
// of a chat, read for the person's words and images, the agent's replies, and the tokens.
// Cursor is not here: its `agent-transcripts` files hold only `role` and `message.content`
// (no time, model, usage or image), so a Cursor thread stays on Harbor's snapshot.
//
// - GitHub Copilot CLI: `<COPILOT_HOME or ~/.copilot>/session-state/<id>/events.jsonl`, one
//   session event per line (types in @github/copilot-sdk `generated/session-events.d.ts`,
//   1.0.107). `user.message` (`content`, `attachments`), `assistant.message` (`content`;
//   `agentId` or `parentToolCallId` on a subagent's), `session.binary_asset` (an attached
//   image's bytes, by `assetId`), and `session.usage_record`, persisted once per model call
//   with `data.usage` shaped as the SDK's `AssistantUsageData` (`model`, `inputTokens` with
//   the cached input in it, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`,
//   `maxPromptTokens`, `isByok`). `model.model_call_success` carries `quotaSnapshots`, the
//   plan's monthly request quotas (seen in a Copilot CLI 1.0.9x events.jsonl; not in the SDK
//   types). `assistant.usage` and `session.usage_info` are `ephemeral` and never on disk.
// - Gemini CLI: `<tmp>/<slug>/chats/session-<time>-<first 8 of the id>.jsonl`
//   (`ChatRecordingService`, bundle of @google/gemini-cli 0.72.1), read with `geminiChat`.
//   A `gemini` message carries `model` and the call's `tokens` (`input` = promptTokenCount,
//   the cached part in it; `cached`; `output`; `thoughts`; `tool`), and its `toolCalls`
//   with each call's `result` parts, where a `read_file` of an image keeps its
//   `inlineData`. A subagent writes `<chats>/<session id>/<its id>.jsonl`.
// - OpenCode: rows in `opencode.db` (`packages/core/src/session/sql.ts`, v2.5.1):
//   `session_message` (`type` user or assistant; a user's `data.text`, an assistant's
//   `data.model.id`, `data.tokens` {input (not cached), output, reasoning, cache {read,
//   write}} as `packages/core/src/session/usage.ts` records them, and `data.content` or
//   `session_part` rows); 1.x keeps `message` (`data.role`, `modelID`, `tokens`) and `part`.
//
// Harbor hands Gemini CLI, OpenCode and Cursor an image as a line of the message
// (`Image attached at <path>`, desktop `withImagePaths`), so those lines are the person's
// images here, taken off the words. Reads only; never throws on a line it cannot parse.

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { PlanLimit, ThreadBilling } from '../agent-billing.js';
import { antigravityChats, readAntigravityChat } from '../antigravity-chats.js';
import { geminiContextWindow } from '../model-context.js';
import { geminiChat, lines } from '../transcripts.js';
import { imageTypeOfPath, THREAD_IMAGES_PER_MESSAGE_MAX, type ImageSource } from './thread-images.js';
import { tokenCount, usageTally, type ThreadUsage } from './thread-usage.js';

/** The vendors whose own chat record this file reads. */
export type AgentStoreVendor = 'copilot' | 'gemini' | 'opencode' | 'antigravity';

export const AGENT_STORE_VENDORS: readonly AgentStoreVendor[] = ['copilot', 'gemini', 'opencode', 'antigravity'];

/** One piece of a chat, before `harbor thread` holds it to its limits. */
export interface AgentChatEntry {
  readonly role: 'user' | 'agent';
  readonly text: string;
  /** ISO, or null when the record does not say. */
  readonly at: string | null;
  /** The person's images on this message, in order. Always empty on the agent's. */
  readonly images: readonly ImageSource[];
}

/** One chat read from the agent's own record. */
export interface AgentThread {
  /** Oldest first. */
  readonly entries: readonly AgentChatEntry[];
  /** Null when the record carries no usage. */
  readonly usage: ThreadUsage | null;
}

/** Where the three agents keep their chats. */
export interface AgentStores {
  /** Copilot's `session-state` folder. */
  readonly copilotSessions: string;
  /** Gemini CLI's `tmp` folder. */
  readonly geminiTmp: string;
  /** OpenCode's database file. */
  readonly opencodeDb: string;
  /**
   * Antigravity CLI's folder (`antigravity-chats.ts`). Left out, Antigravity's chats are not
   * looked for: a test that names the other stores never reads the real one.
   */
  readonly antigravityHome?: string;
}

/** The most turns of per-turn usage kept, as for Claude Code and Codex. */
const MAX_TURNS = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function iso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value).toISOString();
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const row: unknown = JSON.parse(line);
    return isRecord(row) ? row : null;
  } catch {
    return null;
  }
}

/** The line Harbor's desktop app adds to a message for each image it attached (`withImagePaths`). */
const ATTACHED_LINE = /^Image attached at (\/.+|[A-Za-z]:\\.+)$/;

/**
 * A message Harbor sent with images as lines (`<words>\n\nImage attached at <path>` per
 * image): the words alone and each image's path, in order. A message without such lines
 * comes back as it is. Only lines at the end count, so a path quoted mid-message stays text.
 */
export function splitAttachedImages(text: string): { text: string; paths: string[] } {
  const rows = text.split('\n');
  const paths: string[] = [];
  while (rows.length > 0) {
    const last = (rows[rows.length - 1] ?? '').trimEnd();
    const match = ATTACHED_LINE.exec(last);
    if (match === null) break;
    paths.unshift(match[1]!);
    rows.pop();
  }
  if (paths.length === 0) return { text, paths };
  return { text: rows.join('\n').trimEnd(), paths: paths.filter((path) => imageTypeOfPath(path) !== null) };
}

/** Each image a message names by path, its bytes from `kept` when the agent kept them. */
function pathImages(paths: readonly string[], kept: ReadonlyMap<string, ImageSource>): ImageSource[] {
  return paths.slice(0, THREAD_IMAGES_PER_MESSAGE_MAX).map((path) => kept.get(path) ?? { kind: 'path', path });
}

// ─── GitHub Copilot CLI ─────────────────────────────────────────────────────

/** Where Copilot keeps its sessions, honouring `COPILOT_HOME` as Copilot does. */
export function copilotSessionsDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const fromEnv = env['COPILOT_HOME']?.trim();
  return join(fromEnv ? fromEnv : join(home, '.copilot'), 'session-state');
}

/** A Copilot session's events file, or null when there is none. */
export function copilotSessionFile(sessions: string, id: string, kept: string | null): string | null {
  if (kept !== null && basename(kept) === 'events.jsonl' && basename(dirname(kept)) === id && existsSync(kept)) return kept;
  if (!/^[A-Za-z0-9-]{1,128}$/.test(id)) return null;
  const path = join(sessions, id, 'events.jsonl');
  return existsSync(path) ? path : null;
}

/** Copilot's monthly quotas Harbor shows, by `quotaSnapshots` key: the CLI's chat and premium requests. */
const COPILOT_QUOTAS: Readonly<Record<string, string>> = {
  premium_interactions: 'Monthly premium requests',
  chat: 'Monthly chat requests',
};

/** The plan's request quotas in one `quotaSnapshots`, skipping unlimited and empty ones. */
export function copilotQuotaLimits(value: unknown): PlanLimit[] {
  if (!isRecord(value)) return [];
  const limits: PlanLimit[] = [];
  for (const [key, label] of Object.entries(COPILOT_QUOTAS)) {
    const quota = value[key];
    if (!isRecord(quota) || quota['isUnlimitedEntitlement'] === true) continue;
    const entitled = quota['entitlementRequests'];
    const remaining = quota['remainingPercentage'];
    if (typeof entitled !== 'number' || entitled <= 0 || typeof remaining !== 'number' || !Number.isFinite(remaining)) continue;
    const usedPercent = Math.max(0, Math.round((100 - remaining) * 10) / 10);
    limits.push({ label, usedPercent, windowMinutes: null, resetsAt: iso(quota['resetDate']) });
  }
  return limits;
}

/** A Copilot user message that is not the person's own words: a skill or another agent sent it. */
function copilotInjected(data: Record<string, unknown>): boolean {
  const source = str(data['source']);
  if (source !== null && (source.startsWith('skill-') || source.startsWith('agent-'))) return true;
  return data['isAutopilotContinuation'] === true;
}

/** The images on one Copilot user message: asset ids to resolve, or a file's path. */
type CopilotImage = { readonly asset: string } | { readonly source: ImageSource };

function copilotImages(attachments: unknown): CopilotImage[] {
  if (!Array.isArray(attachments)) return [];
  const images: CopilotImage[] = [];
  for (const attachment of attachments) {
    if (!isRecord(attachment)) continue;
    const asset = str(attachment['assetId']);
    const mime = str(attachment['mimeType']);
    if (attachment['type'] === 'blob') {
      const data = str(attachment['data']);
      if (asset !== null) images.push({ asset });
      else if (data !== null && mime?.startsWith('image/') === true) images.push({ source: { kind: 'data', mediaType: mime, base64: data } });
      continue;
    }
    if (attachment['type'] !== 'file') continue;
    const path = str(attachment['path']);
    if (asset !== null && (mime === null || mime.startsWith('image/'))) images.push({ asset });
    else if (path !== null && imageTypeOfPath(path) !== null) images.push({ source: { kind: 'path', path } });
  }
  return images;
}

/**
 * A Copilot chat from its events. The person's `user.message`s (not a subagent's, a skill's
 * or autopilot's), the main agent's `assistant.message`s, and usage from each
 * `session.usage_record` (a replay `checkpoint` copy and a repeat of one `usageId` count
 * once; a subagent's call goes to the turn of its time). `context` is the main agent's
 * last call: its whole prompt (`inputTokens`) against `maxPromptTokens`. `billing` is
 * `api` when every call ran on the person's own key (`isByok`), `subscription` when none
 * did. `limits` are the newest `quotaSnapshots`.
 */
export async function copilotThread(source: AsyncIterable<string> | Iterable<string>): Promise<AgentThread> {
  const tally = usageTally(MAX_TURNS);
  const pending: { role: 'user' | 'agent'; text: string; at: string | null; images: CopilotImage[] }[] = [];
  const assets = new Map<string, ImageSource>();
  const seen = new Set<string>();
  let byok = 0;
  let plan = 0;
  let limits: PlanLimit[] | null = null;
  for await (const line of source) {
    const row = parse(line);
    if (row === null || row['checkpoint'] === true) continue;
    const data = isRecord(row['data']) ? row['data'] : {};
    const at = iso(row['timestamp']);
    const sub = str(row['agentId']) !== null;
    switch (row['type']) {
      case 'user.message': {
        if (sub || copilotInjected(data)) break;
        const text = typeof data['content'] === 'string' ? data['content'].trim() : '';
        const images = copilotImages(data['attachments']);
        if (text === '' && images.length === 0) break;
        tally.prompt(at);
        pending.push({ role: 'user', text, at, images });
        break;
      }
      case 'assistant.message': {
        if (sub || str(data['parentToolCallId']) !== null) break;
        const text = typeof data['content'] === 'string' ? data['content'].trim() : '';
        if (text !== '') pending.push({ role: 'agent', text, at, images: [] });
        break;
      }
      case 'session.binary_asset': {
        const id = str(data['assetId']);
        const mime = str(data['mimeType']);
        const bytes = str(data['data']);
        if (id !== null && bytes !== null && mime?.startsWith('image/') === true) assets.set(id, { kind: 'data', mediaType: mime.toLowerCase(), base64: bytes });
        break;
      }
      case 'session.usage_record': {
        const usage = data['usage'];
        if (!isRecord(usage)) break;
        const accounting = isRecord(usage['accounting']) ? usage['accounting'] : {};
        const key = str(accounting['usageId']) ?? str(usage['apiCallId']) ?? str(row['id']);
        if (key !== null) {
          if (seen.has(key)) break;
          seen.add(key);
        }
        const model = str(usage['model']);
        const prompt = tokenCount(usage['inputTokens']);
        const cacheRead = tokenCount(usage['cacheReadTokens']);
        const cacheWrite = tokenCount(usage['cacheWriteTokens']);
        const entry = { model, input: Math.max(0, prompt - cacheRead - cacheWrite), output: tokenCount(usage['outputTokens']), cacheRead, cacheWrite, cacheWrite1h: 0 };
        if (sub) tally.add(null, entry, at);
        else tally.add(null, entry);
        if (usage['isByok'] === true) byok += 1;
        else if (usage['isByok'] === false) plan += 1;
        if (!sub && prompt > 0) {
          const window = tokenCount(usage['maxPromptTokens']);
          tally.context({ used: prompt, window: window > 0 ? window : null, model });
        }
        break;
      }
      case 'model.model_call_success': {
        const quotas = copilotQuotaLimits(data['quotaSnapshots']);
        if (quotas.length > 0) limits = quotas;
        break;
      }
      default:
        break;
    }
  }
  const entries: AgentChatEntry[] = pending.map((entry) => ({
    role: entry.role,
    text: entry.text,
    at: entry.at,
    images: entry.images
      .map((image) => ('asset' in image ? (assets.get(image.asset) ?? null) : image.source))
      .filter((image): image is ImageSource => image !== null)
      .slice(0, THREAD_IMAGES_PER_MESSAGE_MAX),
  }));
  const usage = tally.done();
  const billing: ThreadBilling | null = byok > 0 && plan === 0 ? 'api' : plan > 0 && byok === 0 ? 'subscription' : null;
  return { entries, usage: usage === null ? null : { ...usage, billing, limits } };
}

// ─── Gemini CLI ─────────────────────────────────────────────────────────────

/** The session's Gemini chat file: the kept path when it is this session's, else found by the id's first 8 characters. */
export async function findGeminiChat(tmp: string, id: string, kept: string | null): Promise<string | null> {
  const isThis = async (path: string): Promise<boolean> => {
    try {
      return (await geminiChat(path)).metadata['sessionId'] === id;
    } catch {
      return false;
    }
  };
  if (kept !== null && /^session-.+\.jsonl?$/.test(basename(kept)) && existsSync(kept) && (await isThis(kept))) return kept;
  if (id.length < 8) return null;
  const short = id.slice(0, 8);
  let slugs: string[];
  try {
    slugs = await readdir(tmp);
  } catch {
    return null;
  }
  for (const slug of slugs) {
    const chats = join(tmp, slug, 'chats');
    let names: string[];
    try {
      names = await readdir(chats);
    } catch {
      continue;
    }
    const matches = names.filter((name) => name.startsWith('session-') && (name.endsWith(`-${short}.jsonl`) || name.endsWith(`-${short}.json`))).sort().reverse();
    for (const name of matches) {
      const path = join(chats, name);
      if (await isThis(path)) return path;
    }
  }
  return null;
}

/** A subagent's chat files for one Gemini session: `<chats>/<session id>/*.jsonl`. */
async function geminiSubagentFiles(chatFile: string, id: string): Promise<string[]> {
  const dir = join(dirname(chatFile), id.replace(/[^A-Za-z0-9_-]/g, '_'));
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.jsonl')).sort().map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** The text of a Gemini message's content: a string, or the `text` of its parts. */
function geminiText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && typeof part['text'] === 'string' && part['thought'] !== true ? part['text'] : ''))
    .filter((text) => text !== '')
    .join('\n');
}

/** Every `inlineData` image in a tool call's result parts, nested `functionResponse.parts` too. */
function inlineImages(value: unknown, out: ImageSource[] = []): ImageSource[] {
  if (Array.isArray(value)) {
    for (const each of value) inlineImages(each, out);
    return out;
  }
  if (!isRecord(value)) return out;
  const inline = value['inlineData'];
  if (isRecord(inline)) {
    const mime = str(inline['mimeType']);
    const data = str(inline['data']);
    if (mime?.startsWith('image/') === true && data !== null) out.push({ kind: 'data', mediaType: mime.toLowerCase(), base64: data });
  }
  const response = value['functionResponse'];
  if (isRecord(response)) inlineImages(response['parts'], out);
  return out;
}

/** The image bytes Gemini kept from its own `read_file` of each path, by path. */
function geminiReadImages(messages: readonly Record<string, unknown>[]): Map<string, ImageSource> {
  const kept = new Map<string, ImageSource>();
  for (const message of messages) {
    if (message['type'] !== 'gemini' || !Array.isArray(message['toolCalls'])) continue;
    for (const call of message['toolCalls']) {
      if (!isRecord(call) || call['name'] !== 'read_file' || !isRecord(call['args'])) continue;
      const path = str(call['args']['file_path']) ?? str(call['args']['absolute_path']);
      const image = inlineImages(call['result'])[0];
      if (path !== null && image !== undefined && !kept.has(path)) kept.set(path, image);
    }
  }
  return kept;
}

/** One Gemini call's tokens as a usage row: `input` holds the cached part; thoughts are output. */
function geminiEntry(message: Record<string, unknown>): { model: string | null; input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; prompt: number } | null {
  const tokens = message['tokens'];
  if (!isRecord(tokens)) return null;
  const prompt = tokenCount(tokens['input']);
  const cached = Math.min(prompt, tokenCount(tokens['cached']));
  return {
    model: str(message['model']),
    input: prompt - cached + tokenCount(tokens['tool']),
    output: tokenCount(tokens['output']) + tokenCount(tokens['thoughts']),
    cacheRead: cached,
    cacheWrite: 0,
    cacheWrite1h: 0,
    prompt,
  };
}

/** A Gemini chat file's messages, a whole-file `.json` (older Gemini CLI) as well as a `.jsonl`. */
async function geminiMessages(path: string): Promise<Record<string, unknown>[]> {
  const chat = await geminiChat(path);
  if (chat.messages.length > 0) return chat.messages;
  const whole = chat.metadata['messages'];
  return Array.isArray(whole) ? whole.filter(isRecord) : [];
}

/**
 * A Gemini chat: the person's `user` messages (a tool's answer, filed as a user message
 * with no text, is left out), each `gemini` message's text, and each one's `tokens` (one
 * model call each). `context` is the last call's prompt (`tokens.input`, what Gemini CLI
 * itself counts as the context) against `geminiContextWindow`. A subagent's calls go to
 * the turn of their time. An `Image attached at` line becomes the image, its bytes from
 * Gemini's own `read_file` of that path when it kept them.
 */
export async function geminiThread(path: string, subagents: readonly string[] = []): Promise<AgentThread> {
  const tally = usageTally(MAX_TURNS);
  const messages = await geminiMessages(path);
  const kept = geminiReadImages(messages);
  const entries: AgentChatEntry[] = [];
  let last: { used: number; model: string | null } | null = null;
  for (const message of messages) {
    const at = iso(message['timestamp']);
    if (message['type'] === 'user') {
      const shown = message['displayContent'] ?? message['content'];
      const raw = geminiText(shown).trim();
      if (raw === '') continue;
      const split = splitAttachedImages(raw);
      tally.prompt(at);
      entries.push({ role: 'user', text: split.text, at, images: pathImages(split.paths, kept) });
      continue;
    }
    if (message['type'] !== 'gemini') continue;
    const text = geminiText(message['content']).trim();
    if (text !== '') entries.push({ role: 'agent', text, at, images: [] });
    const entry = geminiEntry(message);
    if (entry === null) continue;
    const { prompt, ...row } = entry;
    tally.add(str(message['id']), row);
    if (prompt > 0) last = { used: prompt, model: row.model };
  }
  for (const file of subagents) {
    let rows: Record<string, unknown>[];
    try {
      rows = await geminiMessages(file);
    } catch {
      continue;
    }
    for (const message of rows) {
      if (message['type'] !== 'gemini') continue;
      const entry = geminiEntry(message);
      if (entry === null) continue;
      const { prompt: _prompt, ...row } = entry;
      tally.add(null, row, iso(message['timestamp']));
    }
  }
  if (last !== null) tally.context({ used: last.used, window: geminiContextWindow(last.model), model: last.model });
  return { entries, usage: tally.done() };
}

/** A Gemini thread from its chat file, with its subagents' files beside it. */
export async function readGeminiThread(path: string, id: string): Promise<AgentThread> {
  return geminiThread(path, await geminiSubagentFiles(path, id));
}

// ─── OpenCode ───────────────────────────────────────────────────────────────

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

function json(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string') return {};
  return parse(text) ?? {};
}

/** One OpenCode assistant message's tokens as a usage row: `input` is not cached; reasoning is output. */
function opencodeEntry(tokens: unknown, model: string | null): { model: string | null; input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number } | null {
  if (!isRecord(tokens)) return null;
  const cache = isRecord(tokens['cache']) ? tokens['cache'] : {};
  return {
    model,
    input: tokenCount(tokens['input']),
    output: tokenCount(tokens['output']) + tokenCount(tokens['reasoning']),
    cacheRead: tokenCount(cache['read']),
    cacheWrite: tokenCount(cache['write']),
    cacheWrite1h: 0,
  };
}

/** The text parts of an OpenCode message, joined; a `synthetic` part (OpenCode's own) is left out. */
function opencodeText(parts: readonly unknown[]): string {
  return parts
    .map((part) => (isRecord(part) && part['type'] === 'text' && part['synthetic'] !== true && typeof part['text'] === 'string' ? part['text'] : ''))
    .filter((text) => text.trim() !== '')
    .join('\n\n')
    .trim();
}

/** What the rows of one OpenCode session say, either layout. */
interface OpenCodeRow {
  readonly role: 'user' | 'assistant';
  readonly at: string | null;
  readonly text: string;
  readonly model: string | null;
  readonly tokens: unknown;
  readonly id: string | null;
}

function opencodeRowsV2(db: Database, id: string, hasParts: boolean): OpenCodeRow[] {
  const parts = hasParts ? db.prepare('SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal') : null;
  const rows = db.prepare("SELECT id, type, data, time_created FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq").all(id);
  return rows.map((raw) => {
    const row = isRecord(raw) ? raw : {};
    const data = json(row['data']);
    const at = iso(row['time_created']);
    if (row['type'] === 'user') return { role: 'user', at, text: typeof data['text'] === 'string' ? data['text'].trim() : '', model: null, tokens: null, id: str(row['id']) };
    const inline = Array.isArray(data['content']) ? data['content'] : [];
    const content = inline.length > 0 || parts === null ? inline : parts.all(row['id']).map((part) => json(isRecord(part) ? part['data'] : null));
    const model = isRecord(data['model']) ? str(data['model']['id']) : null;
    return { role: 'assistant', at, text: opencodeText(content), model, tokens: data['tokens'], id: str(row['id']) };
  });
}

function opencodeRowsV1(db: Database, id: string): OpenCodeRow[] {
  const parts = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY id');
  const rows = db.prepare('SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id').all(id);
  const out: OpenCodeRow[] = [];
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {};
    const data = json(row['data']);
    const role = data['role'];
    if (role !== 'user' && role !== 'assistant') continue;
    const text = opencodeText(parts.all(row['id']).map((part) => json(isRecord(part) ? part['data'] : null)));
    out.push({ role, at: iso(row['time_created']), text, model: str(data['modelID']), tokens: data['tokens'], id: str(row['id']) });
  }
  return out;
}

/** `read` run on OpenCode's database, opened read-only. Null when it cannot be read here (no database, no `node:sqlite`, a layout not known). */
async function withOpenCodeDb<T>(dbFile: string, read: (db: Database, tables: Set<string>) => T): Promise<T | null> {
  if (dbFile === ':memory:' || !existsSync(dbFile)) return null;
  const Ctor = await sqlite();
  if (Ctor === null) return null;
  let db: Database;
  try {
    db = new Ctor(dbFile, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(isRecord(row) ? row['name'] : '')));
    return read(db, tables);
  } catch {
    // A layout this reader does not know (a newer OpenCode): said, not guessed at.
    return null;
  } finally {
    db.close();
  }
}

/** Whether `id` is a session in OpenCode's database. */
export async function opencodeHasSession(dbFile: string, id: string): Promise<boolean> {
  const found = await withOpenCodeDb(dbFile, (db, tables) => {
    const table = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : null;
    return table === null ? false : db.prepare(`SELECT id FROM ${table} WHERE id = ?`).all(id).length > 0;
  });
  return found === true;
}

/**
 * An OpenCode chat from its database: the person's messages and the agent's text, and each
 * assistant message's `tokens` (one model step each). `context` is the last step's prompt
 * (`input + cache.read + cache.write`); its window is not in the database (it lives in
 * OpenCode's models catalog), so it is null. Billing is left to the caller: the database
 * does not say how the provider was signed in to. Null when the database cannot be read
 * here or has no such session.
 */
export async function readOpenCodeThread(dbFile: string, id: string): Promise<AgentThread | null> {
  const rows = await withOpenCodeDb(dbFile, (db, tables) => {
    if (tables.has('session_v2') && tables.has('session_message')) return opencodeRowsV2(db, id, tables.has('session_part'));
    if (tables.has('session') && tables.has('message') && tables.has('part')) return opencodeRowsV1(db, id);
    return null;
  });
  if (rows === null || rows.length === 0) return null;
  const tally = usageTally(MAX_TURNS);
  const entries: AgentChatEntry[] = [];
  let last: { used: number; model: string | null } | null = null;
  for (const row of rows) {
    if (row.role === 'user') {
      if (row.text === '') continue;
      const split = splitAttachedImages(row.text);
      tally.prompt(row.at);
      entries.push({ role: 'user', text: split.text, at: row.at, images: pathImages(split.paths, new Map()) });
      continue;
    }
    if (row.text !== '') entries.push({ role: 'agent', text: row.text, at: row.at, images: [] });
    const entry = opencodeEntry(row.tokens, row.model);
    if (entry === null) continue;
    tally.add(row.id, entry);
    const prompt = entry.input + entry.cacheRead + entry.cacheWrite;
    if (prompt > 0) last = { used: prompt, model: entry.model };
  }
  if (last !== null) tally.context({ used: last.used, window: null, model: last.model });
  return { entries, usage: tally.done() };
}

// ─── Any of the three ───────────────────────────────────────────────────────

/** The agent's own record of a chat, when it is on this machine. */
export type AgentRecord =
  | { readonly vendor: 'copilot' | 'gemini'; readonly path: string }
  | { readonly vendor: 'opencode'; readonly db: string }
  | { readonly vendor: 'antigravity'; readonly home: string; readonly cwd: string };

/** Where a record is, in words, for a chat that could not be read. */
export function recordPlace(record: AgentRecord): string {
  if (record.vendor === 'opencode') return record.db;
  if (record.vendor === 'antigravity') return `Antigravity CLI (agy acp) did not replay it from ${record.home}`;
  return record.path;
}

/** Where `vendor`'s record of session `id` is, or null. `kept` is the path the hook kept. */
export async function findAgentRecord(vendor: AgentStoreVendor, id: string, kept: string | null, stores: AgentStores): Promise<AgentRecord | null> {
  if (vendor === 'copilot') {
    const path = copilotSessionFile(stores.copilotSessions, id, kept);
    return path === null ? null : { vendor, path };
  }
  if (vendor === 'gemini') {
    const path = await findGeminiChat(stores.geminiTmp, id, kept);
    return path === null ? null : { vendor, path };
  }
  if (vendor === 'antigravity') {
    if (stores.antigravityHome === undefined) return null;
    const [chat] = await antigravityChats(stores.antigravityHome, id);
    // ACP replays a chat for a folder: its own, else the home folder.
    return chat === undefined ? null : { vendor, home: stores.antigravityHome, cwd: chat.cwd ?? homedir() };
  }
  return (await opencodeHasSession(stores.opencodeDb, id)) ? { vendor, db: stores.opencodeDb } : null;
}

/** The chat in one agent record. Throws when its file cannot be read. */
export async function readAgentRecord(record: AgentRecord, id: string): Promise<AgentThread | null> {
  if (record.vendor === 'opencode') return readOpenCodeThread(record.db, id);
  if (record.vendor === 'antigravity') {
    // Listed but not replayed (agy gone, signed out, too slow): said, never an empty chat.
    const read = await readAntigravityChat(id, record.cwd);
    if (read === null) throw new Error(recordPlace(record));
    return read;
  }
  return record.vendor === 'copilot' ? copilotThread(lines(record.path)) : readGeminiThread(record.path, id);
}

/** Every image on the person's messages in a chat, in order: the only images `--image` answers. */
export function personImages(thread: AgentThread): ImageSource[] {
  return thread.entries.flatMap((entry) => (entry.role === 'user' ? entry.images : []));
}
