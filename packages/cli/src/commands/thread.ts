// `harbor thread <sessionId>`: one thread's whole chat, for the Threads page.
// For a Claude Code session it reads the agent's own transcript (the person's
// typed prompts and the agent's replies, nothing else); for any other agent, or
// when that file is gone, it falls back to the prompts and reply the hooks kept
// in the handoff snapshot. Harbor's memory events come from the recall log, at
// their real times. Reads local files only; writes nothing, sends nothing.

import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { ConsoleUsageError, oneLine } from '../console-format.js';
import { handoffDir, recallOutcomesFile } from '../paths.js';
import { lines, transcriptRoots } from '../transcripts.js';

/** The most messages one answer carries: the newest ones. */
export const THREAD_MESSAGES_MAX = 400;

/** The most characters one message carries: a longer one is cut at its head. */
export const THREAD_TEXT_MAX = 20_000;

/** The longest session id taken. Agents' ids are UUIDs or close to it. */
const ID_MAX = 120;

export interface ThreadMessage {
  readonly role: 'user' | 'agent';
  readonly text: string;
  /** When it was said, ISO, or null when the source does not say. */
  readonly at: string | null;
}

/** One moment Harbor's memory reached the session, from the recall log. */
export interface ThreadEvent {
  /** `delivered`: the first prompt; `delivered-delta`: what changed; `redelivered-after-compact`: after compaction. */
  readonly kind: 'start' | 'update' | 'afterCompact';
  readonly at: string;
}

/** One thread in full. The shape `harbor thread <id> --json` prints under `thread`. */
export interface ThreadDetail {
  readonly id: string;
  readonly vendor: string;
  /** 'transcript' when the agent's own chat file was read, 'snapshot' when only Harbor's kept prompts were. */
  readonly source: 'transcript' | 'snapshot';
  /** Oldest first. */
  readonly messages: readonly ThreadMessage[];
  /** Oldest first. */
  readonly events: readonly ThreadEvent[];
  /** True when older messages were left out, or a message was cut. */
  readonly truncated: boolean;
}

export interface ThreadResult {
  readonly ok: true;
  readonly thread: ThreadDetail;
}

export interface ThreadOptions {
  /** The snapshot folder. Defaults to `handoffDir()`, read at call time. */
  readonly dir?: string;
  /** The recall log. Defaults to `recallOutcomesFile()`, read at call time. */
  readonly recallLog?: string;
  /** Claude Code's projects folder. Defaults to `transcriptRoots().claude`, read at call time. */
  readonly claudeProjects?: string;
}

const EVENT_KINDS: Readonly<Record<string, ThreadEvent['kind']>> = {
  delivered: 'start',
  'delivered-delta': 'update',
  'redelivered-after-compact': 'afterCompact',
};

/**
 * Text a person did not type, though Claude Code files it as a user line: slash
 * command echoes, their output, `!` shell runs, hook and system notes, and
 * background task notices.
 */
const INJECTED = /^<(command-|local-command|system-reminder|bash-|user-prompt-submit-hook|task-notification)/;

/** Claude Code's own note when the person stopped a turn. Not something they typed. */
const INTERRUPTED = /^\[Request interrupted by user/;

/** A system note appended to a typed prompt, to be taken off it. */
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** A session id that names one file and nothing else: no separators, no `..`, no leading `-`, not too long. */
export function validThreadId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= ID_MAX && !id.startsWith('-') && !/[/\\\0]/.test(id) && id !== '.' && id !== '..';
}

/** The hooks' file-name form of a value (`safeName` in `hooks/_handoff.mjs`). */
function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
}

/** A person's typed words from one user line's text, or null when it is not theirs. */
function typedText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '' || INJECTED.test(trimmed) || INTERRUPTED.test(trimmed)) return null;
  const clean = trimmed.replace(REMINDER, '').trim();
  return clean === '' ? null : clean;
}

/** What the person typed on one Claude Code user line, or null for a tool result, a note or an echo. */
function userText(row: Record<string, unknown>): string | null {
  if (row['isMeta'] === true || row['isCompactSummary'] === true || row['isVisibleInTranscriptOnly'] === true) return null;
  const message = row['message'];
  if (!isRecord(message)) return null;
  const content = message['content'];
  if (typeof content === 'string') return typedText(content);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    // A tool's answer goes back to the agent on a user line: it is never the person's.
    if (block['type'] === 'tool_result') return null;
    if (block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = typedText(block['text']);
    if (text !== null) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** The agent's words on one Claude Code assistant line: its text blocks, never tool calls or thinking. */
function agentText(row: Record<string, unknown>): string | null {
  const message = row['message'];
  if (!isRecord(message)) return null;
  // Claude Code's own stand-in reply ("No response requested."), not the model's.
  if (message['model'] === '<synthetic>') return null;
  const content = message['content'];
  if (typeof content === 'string') return content.trim() === '' ? null : content.trim();
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = block['text'].trim();
    if (text !== '') parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/**
 * The chat in a Claude Code transcript's lines, oldest first: what the person
 * typed and what the agent said back, one agent message per turn (the text
 * between two prompts, joined). Tool calls and results, thinking, slash
 * commands, system and hook notes, and subagents' lines are left out. A line
 * that is not JSON is skipped. At most {@link THREAD_MESSAGES_MAX} messages,
 * the newest, each at most {@link THREAD_TEXT_MAX} characters.
 */
export async function chatFromLines(source: AsyncIterable<string> | Iterable<string>): Promise<{ messages: ThreadMessage[]; truncated: boolean }> {
  let messages: { role: ThreadMessage['role']; text: string; at: string | null }[] = [];
  let truncated = false;
  for await (const line of source) {
    // Cheap first: most lines are tool traffic and progress rows.
    if (!line.includes('"user"') && !line.includes('"assistant"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row['isSidechain'] === true) continue;
    const role = row['type'] === 'user' ? 'user' : row['type'] === 'assistant' ? 'agent' : null;
    if (role === null) continue;
    const text = role === 'user' ? userText(row) : agentText(row);
    if (text === null) continue;
    const last = messages[messages.length - 1];
    if (role === 'agent' && last?.role === 'agent') {
      // One turn's text arrives a block per line, between its tool calls: one message.
      last.text = `${last.text}\n\n${text}`;
    } else {
      messages.push({ role, text, at: isoOrNull(row['timestamp']) });
    }
    const current = messages[messages.length - 1];
    if (current !== undefined && current.text.length > THREAD_TEXT_MAX) {
      current.text = current.text.slice(0, THREAD_TEXT_MAX);
      truncated = true;
    }
    // Keep memory bounded on a long transcript: drop the oldest in batches.
    if (messages.length > THREAD_MESSAGES_MAX * 2) {
      messages = messages.slice(-THREAD_MESSAGES_MAX);
      truncated = true;
    }
  }
  if (messages.length > THREAD_MESSAGES_MAX) {
    messages = messages.slice(-THREAD_MESSAGES_MAX);
    truncated = true;
  }
  return { messages, truncated };
}

/** The session's memory events in the recall log, oldest first. Rows that are not JSON are skipped. */
export function eventsFromLog(text: string, id: string): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || !line.includes(id)) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row['sessionId'] !== id) continue;
    const kind = typeof row['outcome'] === 'string' ? EVENT_KINDS[row['outcome']] : undefined;
    const at = isoOrNull(row['at']);
    if (kind === undefined || at === null) continue;
    events.push({ kind, at });
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** What `runThread` reads from a handoff snapshot. */
export interface ThreadSnapshot {
  readonly vendor: string;
  readonly at: string | null;
  readonly transcriptPath: string | null;
  readonly prompts: readonly { at: string; text: string }[];
  readonly reply: string | null;
}

function snapshotOf(value: unknown, id: string): ThreadSnapshot | null {
  if (!isRecord(value) || value['sessionId'] !== id) return null;
  const vendor = stringOrNull(value['vendor']);
  if (vendor === null) return null;
  const prompts: { at: string; text: string }[] = [];
  if (Array.isArray(value['prompts'])) {
    for (const item of value['prompts']) {
      if (isRecord(item) && typeof item['at'] === 'string' && typeof item['text'] === 'string') {
        prompts.push({ at: item['at'], text: item['text'] });
      }
    }
  }
  return {
    vendor,
    at: isoOrNull(value['at']),
    transcriptPath: stringOrNull(value['transcriptPath']),
    prompts,
    reply: stringOrNull(value['lastReply']),
  };
}

/** The newest snapshot the hooks kept for this session, whatever the agent, or null. */
async function readSnapshot(dir: string, id: string): Promise<ThreadSnapshot | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const suffix = `-${safeName(id)}.json`;
  let best: ThreadSnapshot | null = null;
  for (const name of names) {
    if (!name.startsWith('snap-') || !name.endsWith(suffix)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    const snapshot = snapshotOf(parsed, id);
    if (snapshot === null) continue;
    if (best === null || Date.parse(snapshot.at ?? '') > Date.parse(best.at ?? '')) best = snapshot;
  }
  return best;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * The session's Claude Code transcript: the path the hook kept when it names
 * this session's file, else `<projects>/<folder>/<id>.jsonl` in any project
 * folder. Null when there is none.
 */
async function findClaudeTranscript(projects: string, id: string, kept: string | null): Promise<string | null> {
  const fileName = `${id}.jsonl`;
  if (kept !== null && basename(kept) === fileName && (await isFile(kept))) return kept;
  let folders: string[];
  try {
    folders = await readdir(projects);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const candidate = join(projects, folder, fileName);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/** The snapshot's prompts and last reply as a chat. The reply's time is the snapshot's when it came after the last prompt. */
export function chatFromSnapshot(snapshot: ThreadSnapshot): ThreadMessage[] {
  const messages: ThreadMessage[] = snapshot.prompts.map((p) => ({ role: 'user', text: p.text, at: isoOrNull(p.at) }));
  if (snapshot.reply !== null) {
    const lastPrompt = Date.parse(snapshot.prompts[snapshot.prompts.length - 1]?.at ?? '');
    const at = snapshot.at !== null && (!Number.isFinite(lastPrompt) || Date.parse(snapshot.at) > lastPrompt) ? snapshot.at : null;
    messages.push({ role: 'agent', text: snapshot.reply, at });
  }
  return messages;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * One thread in full. Throws {@link ConsoleUsageError} for an id that is not
 * one, or one with neither a snapshot nor a Claude Code transcript here.
 */
export async function runThread(id: string, options: ThreadOptions = {}): Promise<ThreadResult> {
  if (!validThreadId(id)) {
    throw new ConsoleUsageError('That is not a thread id: give the session id harbor threads lists.');
  }
  const snapshot = await readSnapshot(options.dir ?? handoffDir(), id);
  const vendor = snapshot?.vendor ?? 'claude';
  const transcript =
    vendor === 'claude'
      ? await findClaudeTranscript(options.claudeProjects ?? transcriptRoots().claude, id, snapshot?.transcriptPath ?? null)
      : null;
  if (snapshot === null && transcript === null) {
    throw new ConsoleUsageError(`No thread ${id} on this machine. Run harbor threads to see the ones there are.`);
  }
  const logText = await readText(options.recallLog ?? recallOutcomesFile());
  const events = logText === null ? [] : eventsFromLog(logText, id);

  if (transcript !== null) {
    try {
      const chat = await chatFromLines(lines(transcript));
      return { ok: true, thread: { id, vendor, source: 'transcript', messages: chat.messages, events, truncated: chat.truncated } };
    } catch {
      // Unreadable now (moved, or no permission): the snapshot still says something.
      if (snapshot === null) throw new ConsoleUsageError(`Thread ${id}'s transcript could not be read: ${transcript}`);
    }
  }
  const messages = snapshot === null ? [] : chatFromSnapshot(snapshot);
  return { ok: true, thread: { id, vendor, source: 'snapshot', messages, events, truncated: false } };
}

const EVENT_WORDS: Readonly<Record<ThreadEvent['kind'], string>> = {
  start: 'Harbor sent its rules and memories',
  update: 'Harbor sent what changed',
  afterCompact: 'Harbor sent them again after compaction',
};

function eventLine(event: ThreadEvent | undefined): string {
  return event === undefined ? '' : `  - ${EVENT_WORDS[event.kind]}`;
}

/** The thread as a terminal reads it: each message on one line, Harbor's events between them by time. */
export function renderThread(result: ThreadResult): string {
  const { thread } = result;
  const out: string[] = [];
  let next = 0;
  // Each event goes before the first message said after it.
  for (const message of thread.messages) {
    const at = message.at === null ? Number.NaN : Date.parse(message.at);
    while (next < thread.events.length && Date.parse(thread.events[next]?.at ?? '') <= at) {
      out.push(eventLine(thread.events[next]));
      next += 1;
    }
    out.push(`${message.role === 'user' ? 'You  ' : 'Agent'}  ${oneLine(message.text, 100)}`);
  }
  for (const event of thread.events.slice(next)) out.push(eventLine(event));
  const from = thread.source === 'transcript' ? 'its transcript' : 'the prompts Harbor kept';
  const head = `Thread ${thread.id} (${thread.vendor}), from ${from}${thread.truncated ? ', some of it left out' : ''}.`;
  return [head, '', ...(out.length > 0 ? out : ['(nothing said yet)'])].join('\n');
}
