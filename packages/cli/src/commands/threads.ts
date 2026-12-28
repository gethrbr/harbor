// `harbor threads`: the Threads page in the terminal. Each agent session on
// this machine, newest first: its last prompts and last reply (the handoff
// snapshot the hooks keep), and how often Harbor's context reached it (the
// recall log). Reads two local files, and the transcripts of the few chats whose
// Claude Code process runs now, for work they left running; writes nothing, sends nothing.

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

// `../../hooks/`: the package-root build output, from both `src/commands/` and
// `dist/commands/`, as `doctor.ts` imports `_guardrail.mjs`. One line, so the
// directive stays on the specifier.
// @ts-expect-error - a plain `.mjs` hook module with no types, typed by `HandoffNames` below.
// prettier-ignore
import * as untypedHandoff from '../../hooks/_handoff.mjs';
// The person's own words in a message Harbor carried a chat into (a fork or an agent switch),
// in today's fence and the formats before it. Same path and directive as above.
// @ts-expect-error - a plain `.mjs` hook module with no types, typed by `OwnWords` below.
// prettier-ignore
import { ownWords as untypedOwnWords } from '../../hooks/_carried.mjs';
// A chat's title from the person's asks, and the sessions of one chat. Same path and directive.
// @ts-expect-error - a plain `.mjs` hook module with no types, typed by `TitleModule` below.
// prettier-ignore
import * as untypedTitle from '../../hooks/_title.mjs';

import { antigravityChats, type AntigravityChat } from '../antigravity-chats.js';
import { claudeChats, type ClaudeChat } from '../claude-chats.js';
import { age, oneLine, plural } from '../console-format.js';
import { OUTSIDE_REPOS_ORIGIN, effectiveOrigin, isLocalRepoKey, normalizeOriginUrl } from '../origin.js';
import { handoffDir, harborDir, recallOutcomesFile } from '../paths.js';
import { readSyncedConfig } from '../state.js';
import { transcriptRoots } from '../transcripts.js';
import { liveBackground } from './thread-background.js';

interface HandoffNames {
  vendorName(vendor: unknown): string;
}

const { vendorName } = untypedHandoff as HandoffNames;

interface TitledSession {
  readonly id: string;
  readonly at: number;
  /** The person's asks in this session, oldest first (`chatSessions`). */
  readonly asks: readonly string[];
}

interface TitleModule {
  chatSessions(snaps: readonly unknown[]): {
    sessions: readonly TitledSession[];
    chatOf(id: string): string;
  };
  titleOfSessions(members: readonly TitledSession[], names: { agent: string; repo: string }): string;
  isSubstantive(text: string): boolean;
  plainAsk(text: string): string;
}

const titles = untypedTitle as TitleModule;
const ownWords = untypedOwnWords as (text: string) => string;

/** The first kept prompt in the person's own words: a chat Harbor carried in is not what they asked. */
function firstAsk(thread: AgentThread): string | null {
  for (const prompt of thread.prompts) {
    const words = ownWords(prompt.text).trim();
    if (words !== '') return words;
  }
  return null;
}

/** The most asks `titleAsks` keeps. */
export const TITLE_ASKS_MAX = 4;
/** About the most characters `titleAsks` keeps, all asks together. */
export const TITLE_ASKS_CHARS = 1_500;

/**
 * What an AI title is written from: the chat's first few substantive asks (the title's own
 * skip rule: no "yes", "ok yalla", slash commands or pasted handoffs), made plain, the
 * original session's first, about {@link TITLE_ASKS_CHARS} characters in all.
 */
export function titleAsks(members: readonly TitledSession[]): string[] {
  const kept: string[] = [];
  let room = TITLE_ASKS_CHARS;
  const ordered = [...members].sort((a, b) => a.at - b.at);
  for (const ask of ordered.flatMap((member) => member.asks)) {
    if (kept.length === TITLE_ASKS_MAX || room <= 0) break;
    if (!titles.isSubstantive(ask)) continue;
    const plain = titles.plainAsk(ask).slice(0, room);
    if (plain === '' || kept.includes(plain)) continue;
    kept.push(plain);
    room -= plain.length;
  }
  return kept;
}

/** The most threads one answer carries. The hooks prune snapshots after 7 days, so this is rarely reached. */
export const THREADS_MAX = 200;

/** The file name the hooks give a session's snapshot (`snapshotPath` in `hooks/_handoff.mjs`). */
const SNAPSHOT_FILE = /^snap-.+\.json$/;

export interface ThreadPrompt {
  readonly at: string;
  readonly text: string;
}

/** How often Harbor's context reached one session, from the recall log. */
export interface ThreadDelivery {
  /** The rules and memories a session got on its first prompt (`delivered`). */
  readonly start: number;
  /** What changed since, sent on a later prompt (`delivered-delta`). */
  readonly updates: number;
  /** Sent again after the agent's context was compacted (`redelivered-after-compact`). */
  readonly afterCompact: number;
  /** Prompts where Harbor had nothing new to add (`empty-bundle`, `no-shift`). */
  readonly nothingNew: number;
}

/** One agent session on this machine. The shape `harbor threads --json` prints and the app reads. */
export interface AgentThread {
  readonly id: string;
  readonly vendor: string;
  readonly originUrl: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly cwd: string | null;
  /** The last activity: the newest of the snapshot and the session's recall rows. ISO. */
  readonly at: string;
  readonly prompts: readonly ThreadPrompt[];
  readonly reply: string | null;
  readonly delivery: ThreadDelivery;
  /**
   * The chat's title (`hooks/_title.mjs`): its first substantive ask, cleaned, from every
   * session of it (a switched, forked or resumed chat keeps the original's), else
   * "<agent> chat in <repo>". No model writes it.
   */
  readonly title: string;
  /**
   * The chat's first few substantive asks, made plain ({@link titleAsks}): what the desktop
   * app has the person's own agent write a short title from. Empty when there is none.
   */
  readonly asks: readonly string[];
  /**
   * How many tasks the chat's agent left running in the background (a Claude Code shell
   * command or watch, `thread-background.ts`), while its process lives. Left out when none.
   */
  readonly background?: number;
}

export interface ThreadsResult {
  readonly threads: readonly AgentThread[];
}

export interface ThreadsOptions {
  /** The snapshot folder. Defaults to `handoffDir()`, read at call time. */
  readonly dir?: string;
  /** The recall log. Defaults to `recallOutcomesFile()`, read at call time. */
  readonly recallLog?: string;
  /** Claude Code's projects folder. Defaults to `transcriptRoots().claude`, read at call time. */
  readonly claudeProjects?: string;
  /** Claude Code's live sessions folder. Defaults to the one beside `claudeProjects`. */
  readonly claudeSessions?: string;
  /**
   * Antigravity CLI's folder (`antigravity-chats.ts`), whose chats are listed too: Harbor has
   * no hooks there to snapshot them. Left out, they are not (a test never reads the real one).
   */
  readonly antigravityHome?: string;
  /**
   * The origins this machine follows, which an Antigravity chat's folder must be keyed on to
   * be listed ({@link followedOriginOf}). Defaults to {@link followedOrigins}, read at call time.
   */
  readonly origins?: readonly string[];
  /** Test seam: the temp folders whose Antigravity chats are left out. Defaults to `tempRoots()`. */
  readonly tempRoots?: readonly string[];
  /** Test seam: the time a watch's timeout is judged against. Defaults to `Date.now`. */
  readonly now?: () => number;
}

type DeliveryKey = keyof ThreadDelivery;

const OUTCOME_KEYS: Readonly<Record<string, DeliveryKey>> = {
  delivered: 'start',
  'delivered-delta': 'updates',
  'redelivered-after-compact': 'afterCompact',
  'empty-bundle': 'nothingNew',
  'no-shift': 'nothingNew',
};

interface SessionLog {
  readonly delivery: Record<DeliveryKey, number>;
  last: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function timeOf(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * The repo's name as a person reads it: the origin's last path segment without
 * `.git`, else the folder's name, else null. A reserved key (a repo with no
 * remote, or folders outside a repo) has no name in its URL, so the folder names it.
 */
export function repoName(originUrl: string | null, cwd: string | null): string | null {
  if (originUrl !== null && originUrl !== OUTSIDE_REPOS_ORIGIN && !isLocalRepoKey(originUrl)) {
    const last = originUrl.replace(/[/\\]+$/, '').split(/[/:\\]/).pop() ?? '';
    const name = last.replace(/\.git$/i, '');
    if (name !== '') return name;
  }
  if (cwd !== null) {
    const folder = basename(cwd.replace(/[/\\]+$/, ''));
    if (folder !== '') return folder;
  }
  return null;
}

/**
 * Per session, the delivery counts and the newest row's time. Rows that are not
 * JSON, or have no session id, are skipped: the log is appended to while it is
 * read, so a torn last line is normal.
 */
export function readRecallLog(text: string): Map<string, SessionLog> {
  const sessions = new Map<string, SessionLog>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const sessionId = stringOrNull(row['sessionId']);
    if (sessionId === null) continue;
    const session = sessions.get(sessionId) ?? {
      delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
      last: Number.NaN,
    };
    sessions.set(sessionId, session);
    const at = timeOf(row['at']);
    if (Number.isFinite(at) && (Number.isNaN(session.last) || at > session.last)) session.last = at;
    const key = typeof row['outcome'] === 'string' ? OUTCOME_KEYS[row['outcome']] : undefined;
    if (key !== undefined) session.delivery[key] += 1;
  }
  return sessions;
}

function promptsOf(value: unknown): ThreadPrompt[] {
  if (!Array.isArray(value)) return [];
  const prompts: ThreadPrompt[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { at, text } = item;
    if (typeof at !== 'string' || typeof text !== 'string') continue;
    prompts.push({ at, text });
  }
  return prompts;
}

/**
 * One snapshot file's contents as a thread, or null when it is not one (no
 * session id, no agent, no time). `logs` adds the session's recall rows.
 */
export function threadFromSnapshot(snapshot: unknown, logs: ReadonlyMap<string, SessionLog>): AgentThread | null {
  if (!isRecord(snapshot)) return null;
  const id = stringOrNull(snapshot['sessionId']);
  const vendor = stringOrNull(snapshot['vendor']);
  if (id === null || vendor === null) return null;
  const log = logs.get(id);
  const prompts = promptsOf(snapshot['prompts']);
  const times = [timeOf(snapshot['at']), ...prompts.map((p) => timeOf(p.at)), log?.last ?? Number.NaN].filter(
    (t) => Number.isFinite(t)
  );
  if (times.length === 0) return null;
  const originUrl = stringOrNull(snapshot['originUrl']);
  const cwd = stringOrNull(snapshot['cwd']);
  const delivery = log?.delivery ?? { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 };
  return {
    id,
    vendor,
    originUrl,
    repo: repoName(originUrl, cwd),
    branch: stringOrNull(snapshot['branch']),
    cwd,
    at: new Date(Math.max(...times)).toISOString(),
    prompts,
    reply: stringOrNull(snapshot['lastReply']),
    delivery: { ...delivery },
    title: '',
    asks: [],
  };
}

/**
 * The origins this machine follows: the synced allowlist the hooks gate on, else the last
 * copy of it read whole, as the hooks fall back to it (`readSyncedConfig` in
 * `hooks/_credentials.mjs`). Empty when Harbor is not set up here.
 */
export async function followedOrigins(): Promise<string[]> {
  const config = await readSyncedConfig();
  if (config !== null) return config.origins.map((origin) => normalizeOriginUrl(origin)).filter(Boolean);
  const lastGood = await readText(join(harborDir(), 'synced-origins.last-good.json'));
  if (lastGood === null) return [];
  try {
    const parsed: unknown = JSON.parse(lastGood);
    const origins = isRecord(parsed) ? parsed['origins'] : null;
    return Array.isArray(origins) ? origins.map((origin) => normalizeOriginUrl(String(origin))).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * The origin a chat run in `cwd` is keyed on when this machine follows it, else null: the
 * hooks' own rule (`sessionOrigin`), so an Antigravity chat is listed exactly where a Claude
 * Code chat is. A Claude Code chat is listed only once Harbor's prompt hook kept a snapshot
 * of it, which it does only in a folder this machine follows, never in the home folder.
 * Listed from agy's own table without that rule, every folder agy ever ran in became a
 * project in Threads and in "New chat in": the home folder, a repo Harbor is off in, and a
 * scratch folder a script made and deleted ("agy-cap-scratch", "proof"; Roei, 2026-12-15).
 * Asked of git once per folder through `cache`.
 */
export function followedOriginOf(cwd: string | null, followed: readonly string[], cache: Map<string, string>): string | null {
  if (cwd === null) return null;
  if (!cache.has(cwd)) {
    let probe = cwd;
    // A deleted worktree (e.g. `.claude/worktrees/feat-x`) has no directory for git to inspect;
    // walk up to the nearest existing ancestor so its parent repo's origin still matches.
    if (!existsSync(probe)) {
      let parent = dirname(probe);
      while (parent !== probe && !existsSync(parent)) {
        probe = parent;
        parent = dirname(probe);
      }
      if (existsSync(parent)) probe = parent;
    }
    cache.set(cwd, effectiveOrigin(probe, followed));
  }
  const origin = cache.get(cwd) ?? '';
  return origin !== '' && followed.includes(origin) ? origin : null;
}

/**
 * One Antigravity chat as a thread: its first message is its prompt and its title, and its
 * repo is named from `originUrl`, the origin its folder is followed under
 * ({@link followedOriginOf}), as a Claude Code chat's snapshot names it.
 */
export function threadFromAntigravity(
  chat: AntigravityChat,
  originUrl: string | null,
  logs?: ReadonlyMap<string, SessionLog>
): AgentThread {
  const repo = repoName(originUrl, chat.cwd);
  const log = logs?.get(chat.id);
  const delivery = log?.delivery ?? { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 };
  const times = [Date.parse(chat.at), log?.last ?? Number.NaN].filter((t) => Number.isFinite(t));
  const at = times.length > 0 ? new Date(Math.max(...times)).toISOString() : chat.at;
  // Titled by a Claude Code chat's own rule: its first substantive ask cleaned ("hi" and a
  // slash command are skipped), else "<agent> chat in <repo>". Its first message as it was,
  // up to 80 characters, was a second rule: the row read "fix the login page pls and also
  // check the..." where a Claude Code chat's read "Fix the login page", and a "היי" chat was
  // titled "היי" and sent to the AI title writer with nothing to title.
  const session: TitledSession = { id: chat.id, at: Date.parse(chat.at), asks: chat.preview === '' ? [] : [chat.preview] };
  return {
    id: chat.id,
    vendor: 'antigravity',
    originUrl,
    repo,
    branch: null,
    cwd: chat.cwd,
    at,
    prompts: chat.preview === '' ? [] : [{ at: chat.at, text: chat.preview }],
    reply: chat.reply ?? null,
    delivery: { ...delivery },
    title: titles.titleOfSessions([session], { agent: vendorName('antigravity'), repo: repo ?? '' }),
    asks: titleAsks([session]),
  };
}

/** One Claude Code chat read directly from its transcript as a thread. */
export function threadFromClaudeChat(chat: ClaudeChat, logs: ReadonlyMap<string, SessionLog>): AgentThread {
  const repo = repoName(chat.originUrl, chat.cwd);
  const log = logs.get(chat.id);
  const delivery = log?.delivery ?? { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 };
  const times = [Date.parse(chat.at), log?.last ?? Number.NaN].filter((t) => Number.isFinite(t));
  const at = times.length > 0 ? new Date(Math.max(...times)).toISOString() : chat.at;
  const session: TitledSession = {
    id: chat.id,
    at: Date.parse(chat.prompts[0]?.at ?? at),
    asks: chat.prompts.map((prompt) => prompt.text),
  };
  return {
    id: chat.id,
    vendor: 'claude',
    originUrl: chat.originUrl,
    repo,
    branch: chat.branch,
    cwd: chat.cwd,
    at,
    prompts: chat.prompts,
    reply: chat.reply,
    delivery: { ...delivery },
    title: titles.titleOfSessions([session], { agent: vendorName('claude'), repo: repo ?? '' }),
    asks: titleAsks([session]),
  };
}

/** Antigravity's chats in `home` as threads, those in a folder `followed` covers only. Never throws. */
async function antigravityThreads(
  home: string,
  followed: readonly string[],
  logs: ReadonlyMap<string, SessionLog>,
  scratch?: readonly string[]
): Promise<AgentThread[]> {
  const cache = new Map<string, string>();
  const chats = await antigravityChats(home, undefined, scratch).catch(() => []);
  return chats.flatMap((chat) => {
    const originUrl = followedOriginOf(chat.cwd, followed, cache);
    return originUrl === null ? [] : [threadFromAntigravity(chat, originUrl, logs)];
  });
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function snapshotNames(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => SNAPSHOT_FILE.test(name));
  } catch {
    // No folder yet: no agent session has run with Harbor on this machine.
    return [];
  }
}

/**
 * Every session the hooks kept a snapshot of, newest first, at most
 * {@link THREADS_MAX}. A missing folder or log is an empty answer, a file that
 * is not a snapshot is skipped, and nothing is ever written.
 */
export async function runThreads(options: ThreadsOptions = {}): Promise<ThreadsResult> {
  const dir = options.dir ?? handoffDir();
  const logText = await readText(options.recallLog ?? recallOutcomesFile());
  const log = logText === null ? new Map<string, SessionLog>() : readRecallLog(logText);

  const byId = new Map<string, AgentThread>();
  const snapshots: unknown[] = [];
  for (const name of await snapshotNames(dir)) {
    const text = await readText(join(dir, name));
    if (text === null) continue;
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(text);
    } catch {
      continue;
    }
    const thread = threadFromSnapshot(snapshot, log);
    if (thread === null) continue;
    snapshots.push(snapshot);
    // One row per session: two files for one id (written under an older name) keep the newer.
    const seen = byId.get(thread.id);
    if (seen === undefined || Date.parse(thread.at) > Date.parse(seen.at)) byId.set(thread.id, thread);
  }

  // Antigravity's and Claude Code's own chats for followed repos, filling in sessions
  // without a hook snapshot (Antigravity before hooks, or Claude Code sessions older than
  // the 7-day snapshot window / run while Harbor was off).
  const projects = options.claudeProjects ?? transcriptRoots().claude;
  const followed = options.origins ?? (await followedOrigins());
  const originCache = new Map<string, string>();
  if (followed.length > 0) {
    const claudeList = await claudeChats(
      projects,
      (cwd) => followedOriginOf(cwd, followed, originCache),
      { skipIds: new Set(byId.keys()), scratch: options.tempRoots }
    ).catch(() => []);
    for (const chat of claudeList) {
      if (!byId.has(chat.id)) byId.set(chat.id, threadFromClaudeChat(chat, log));
    }
  }
  if (options.antigravityHome !== undefined && followed.length > 0) {
    for (const thread of await antigravityThreads(options.antigravityHome, followed, log, options.tempRoots)) {
      if (!byId.has(thread.id)) byId.set(thread.id, thread);
    }
  }

  // Titles: a chat's sessions together, the original's first ask first.
  const { sessions, chatOf } = titles.chatSessions(snapshots);
  const byChat = new Map<string, TitledSession[]>();
  for (const session of sessions) byChat.set(chatOf(session.id), [...(byChat.get(chatOf(session.id)) ?? []), session]);
  const threads = [...byId.values()]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id))
    .slice(0, THREADS_MAX)
    .map((thread) => {
      const members = byChat.get(chatOf(thread.id)) ?? [];
      // A chat no hook kept (Antigravity's or a transcript-only Claude Code chat) brought its own title.
      if (members.length === 0 && thread.title !== '') return thread;
      return {
        ...thread,
        title: titles.titleOfSessions(members, { agent: vendorName(thread.vendor), repo: thread.repo ?? '' }),
        asks: titleAsks(members),
      };
    });
  // The work left running, read only for the Claude Code chats whose process is alive.
  const kept = new Map<string, string>();
  for (const snapshot of snapshots) {
    if (isRecord(snapshot) && typeof snapshot['sessionId'] === 'string' && typeof snapshot['transcriptPath'] === 'string') {
      kept.set(snapshot['sessionId'], snapshot['transcriptPath']);
    }
  }
  const running = await liveBackground(
    threads.filter((thread) => thread.vendor === 'claude').map((thread) => ({ id: thread.id, transcriptPath: kept.get(thread.id) ?? null })),
    { projects, sessions: options.claudeSessions ?? join(dirname(projects), 'sessions'), now: options.now?.() ?? Date.now() }
  ).catch(() => new Map<string, number>());
  return { threads: threads.map((thread) => (running.has(thread.id) ? { ...thread, background: running.get(thread.id) } : thread)) };
}

export function renderThreads(result: ThreadsResult, now: number = Date.now()): string {
  if (result.threads.length === 0) {
    return 'No threads on this machine yet. Each agent session Harbor runs in shows here after its first prompt.';
  }
  const rows = result.threads.map((t) => ({
    when: age(t.at, now),
    agent: oneLine(vendorName(t.vendor), 12),
    repo: oneLine(t.repo ?? '', 24),
    ask: oneLine(t.title || (firstAsk(t) ?? '(no prompt kept)'), 60),
  }));
  const width = (pick: (r: (typeof rows)[number]) => string): number => Math.max(...rows.map((r) => pick(r).length));
  const whenWidth = width((r) => r.when);
  const agentWidth = width((r) => r.agent);
  const repoWidth = width((r) => r.repo);
  return [
    `${plural(result.threads.length, 'thread')} on this machine, newest first.`,
    '',
    ...rows.map((r) => `  ${r.when.padEnd(whenWidth)}  ${r.agent.padEnd(agentWidth)}  ${r.repo.padEnd(repoWidth)}  ${r.ask}`),
  ].join('\n');
}
