// `harbor threads`: the Threads page in the terminal. Each agent session on
// this machine, newest first: its last prompts and last reply (the handoff
// snapshot the hooks keep), and how often Harbor's context reached it (the
// recall log). Reads two local files and writes nothing; sends nothing.

import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

// `../../hooks/`: the package-root build output, from both `src/commands/` and
// `dist/commands/`, as `doctor.ts` imports `_guardrail.mjs`. One line, so the
// directive stays on the specifier.
// @ts-expect-error - a plain `.mjs` hook module with no types, typed by `HandoffNames` below.
// prettier-ignore
import * as untypedHandoff from '../../hooks/_handoff.mjs';

import { age, oneLine, plural } from '../console-format.js';
import { OUTSIDE_REPOS_ORIGIN, isLocalRepoKey } from '../origin.js';
import { handoffDir, recallOutcomesFile } from '../paths.js';

interface HandoffNames {
  vendorName(vendor: unknown): string;
}

const { vendorName } = untypedHandoff as HandoffNames;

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
}

export interface ThreadsResult {
  readonly threads: readonly AgentThread[];
}

export interface ThreadsOptions {
  /** The snapshot folder. Defaults to `handoffDir()`, read at call time. */
  readonly dir?: string;
  /** The recall log. Defaults to `recallOutcomesFile()`, read at call time. */
  readonly recallLog?: string;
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
  };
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
    // One row per session: two files for one id (written under an older name) keep the newer.
    const seen = byId.get(thread.id);
    if (seen === undefined || Date.parse(thread.at) > Date.parse(seen.at)) byId.set(thread.id, thread);
  }

  const threads = [...byId.values()]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id))
    .slice(0, THREADS_MAX);
  return { threads };
}

export function renderThreads(result: ThreadsResult, now: number = Date.now()): string {
  if (result.threads.length === 0) {
    return 'No threads on this machine yet. Each agent session Harbor runs in shows here after its first prompt.';
  }
  const rows = result.threads.map((t) => ({
    when: age(t.at, now),
    agent: oneLine(vendorName(t.vendor), 12),
    repo: oneLine(t.repo ?? '', 24),
    ask: oneLine(t.prompts[0]?.text ?? '(no prompt kept)', 60),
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
