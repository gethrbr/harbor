// The work a Claude Code chat left running in the background: a shell command it started with
// `run_in_background` (or one Claude Code moved there when it outlived its timeout), and a
// `Monitor` watch. The Threads page shows these at the end of the chat ("Watching in the
// background: gh pr checks 289") so a reply like "the watcher will report back" has something
// to point at. Background agents are not in that line: `thread-subagents.ts` already shows them
// running. The thread list's mark counts both (`liveBackground`).
//
// Where each fact comes from, in Claude Code 2.1:
// - the call: a `tool_use` block named `Bash` (its `command`, `description`) or `Monitor` (its
//   `description`, `command`) on a main assistant line;
// - its start: the `tool_result` for that id on a main user line, whose `toolUseResult` holds
//   `backgroundTaskId` (a shell command) or `taskId` with `timeoutMs` and `persistent` (a watch);
// - its end: a `<task-notification>` naming the `<task-id>` with a `<status>` (completed,
//   failed, killed, stopped). Claude Code writes it on a user line, a queued-command row or a
//   queue operation, so any line holding one counts. A watch's events come as notifications
//   with no `<status>`: those do not end it;
// - whether anything is still running at all: a background task lives in the Claude Code process
//   that started it, so once that process is gone so is the task, notification or not. Claude
//   Code keeps `<claude dir>/sessions/<pid>.json` naming the `sessionId` of each live process.
//
// Codex has no background tasks of this kind today, and the agents read from records are not
// covered: they are left out, not guessed.

import { stat, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { lines } from '../transcripts.js';
import { SUBAGENT_FRESH_MS } from './thread-subagents.js';

/** One piece of work the chat left running. */
export interface ThreadBackgroundTask {
  /** Claude Code's id for the task (`b1d0uhkdt`). */
  readonly id: string;
  /** `Bash` for a shell command, `Monitor` for a watch. */
  readonly tool: 'Bash' | 'Monitor';
  /** What it runs or watches, on one short line: the watch's description, else the command. */
  readonly what: string;
  /** When it started, ISO, or null when the line does not say. */
  readonly since: string | null;
}

/** The longest `what` kept. */
const WHAT_MAX = 160;

/** The most tasks one chat carries: the newest. */
export const BACKGROUND_MAX = 20;

const STATUS_TAG = /<status>\s*([a-z_]+)\s*<\/status>/;
const TASK_ID_TAG = /<task-id>\s*([^<\s]+)\s*<\/task-id>/;
const TOOL_USE_ID_TAG = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/;
const NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= WHAT_MAX ? line : `${line.slice(0, WHAT_MAX - 1).trimEnd()}…`;
}

interface Call {
  tool: 'Bash' | 'Monitor';
  what: string;
}

interface Started {
  id: string;
  tool: 'Bash' | 'Monitor';
  what: string;
  since: string | null;
  /** When a watch gives up on its own, epoch ms; null when it does not. */
  expires: number | null;
}

/** Collects the background work in a Claude Code transcript, a line at a time. */
export interface BackgroundTally {
  /** One raw line of the main transcript. */
  line(line: string): void;
  /** The tasks started and not ended, oldest first, at most {@link BACKGROUND_MAX}; `now` drops watches past their timeout. */
  done(now: number): ThreadBackgroundTask[];
}

export function backgroundTally(): BackgroundTally {
  const calls = new Map<string, Call>();
  const started = new Map<string, Started>();
  const ended = new Set<string>();

  const onCall = (block: Record<string, unknown>): void => {
    const id = stringOrNull(block['id']);
    const name = block['name'];
    if (id === null || (name !== 'Bash' && name !== 'Monitor')) return;
    const input = isRecord(block['input']) ? block['input'] : {};
    const command = stringOrNull(input['command']);
    const description = stringOrNull(input['description']);
    // A command says what is running; a watch is named by what it watches.
    const what = name === 'Bash' ? (command ?? description) : (description ?? command);
    calls.set(id, { tool: name, what: oneLine(what ?? name) });
  };

  const onResult = (block: Record<string, unknown>, row: Record<string, unknown>): void => {
    const call = calls.get(String(block['tool_use_id']));
    const result = row['toolUseResult'];
    if (call === undefined || !isRecord(result) || block['is_error'] === true) return;
    const id = stringOrNull(call.tool === 'Bash' ? result['backgroundTaskId'] : result['taskId']);
    if (id === null) return;
    const since = isoOrNull(row['timestamp']);
    const timeout = result['timeoutMs'];
    const expires =
      call.tool === 'Monitor' && result['persistent'] !== true && typeof timeout === 'number' && timeout > 0 && since !== null
        ? Date.parse(since) + timeout
        : null;
    started.set(id, { id, tool: call.tool, what: call.what, since, expires });
  };

  return {
    line(line) {
      // Cheap first: only a call, a start or an end is read.
      const notified = line.includes('<task-notification>');
      if (notified) {
        for (const match of line.matchAll(NOTIFICATION)) {
          const body = match[1] ?? '';
          const id = TASK_ID_TAG.exec(body)?.[1];
          if (id !== undefined && STATUS_TAG.test(body)) ended.add(id);
        }
      }
      const call = line.includes('"tool_use"') && (line.includes('"Bash"') || line.includes('"Monitor"'));
      const start = line.includes('"backgroundTaskId"') || line.includes('"taskId"');
      if (!call && !start) return;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(row) || row['isSidechain'] === true) return;
      const message = row['message'];
      const content = isRecord(message) ? message['content'] : null;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (row['type'] === 'assistant' && block['type'] === 'tool_use') onCall(block);
        else if (row['type'] === 'user' && block['type'] === 'tool_result') onResult(block, row);
      }
    },
    done(now) {
      return [...started.values()]
        .filter((task) => !ended.has(task.id) && (task.expires === null || task.expires > now))
        .slice(-BACKGROUND_MAX)
        .map(({ id, tool, what, since }) => ({ id, tool, what, since }));
    },
  };
}

/** The background work in one transcript, read line by line. */
export async function backgroundIn(lines: AsyncIterable<string> | Iterable<string>, now: number): Promise<ThreadBackgroundTask[]> {
  const tally = backgroundTally();
  for await (const line of lines) tally.line(line);
  return tally.done(now);
}

/** A Claude Code chat for {@link liveBackground}: its id and the transcript path its snapshot kept. */
export interface BackgroundCandidate {
  readonly id: string;
  readonly transcriptPath: string | null;
}

/** A subagent sent off to run in the background: its call's id, its agent id, and when it went. */
export interface LaunchedAgent {
  readonly callId: string;
  readonly agentId: string;
  /** When it was launched, epoch ms; NaN when the line does not say. */
  readonly at: number;
}

/**
 * Collects the subagents a chat sent off to run in the background (`run_in_background`, or a
 * teammate) that it has not heard back from, a line at a time. The chat shows these in its
 * subagents block (`thread-subagents.ts`); this is only for the thread list's mark, so it reads
 * the main transcript cheaply and leaves the subagents' own files to {@link liveBackground}.
 */
export interface LaunchedAgentTally {
  line(line: string): void;
  /** The ones launched and not yet ended, oldest first. */
  done(): LaunchedAgent[];
}

export function launchedAgentTally(): LaunchedAgentTally {
  /** Agent calls with no result yet. */
  const calls = new Set<string>();
  const launched = new Map<string, LaunchedAgent>();
  const ended = new Set<string>();
  const parse = (line: string): Record<string, unknown> | null => {
    try {
      const row: unknown = JSON.parse(line);
      return isRecord(row) && row['isSidechain'] !== true ? row : null;
    } catch {
      return null;
    }
  };
  return {
    line(line) {
      if (line.includes('<task-notification>')) {
        for (const match of line.matchAll(NOTIFICATION)) {
          const body = match[1] ?? '';
          const id = TOOL_USE_ID_TAG.exec(body)?.[1];
          if (id !== undefined && STATUS_TAG.test(body)) ended.add(id);
        }
      }
      const call = line.includes('"tool_use"') && (line.includes('"Agent"') || line.includes('"Task"'));
      // A result is read only for a call still waiting on one, found by its id in the line.
      const result = calls.size > 0 && line.includes('"tool_result"') && [...calls].some((id) => line.includes(id));
      if (!call && !result) return;
      const row = parse(line);
      const message = row?.['message'];
      const content = isRecord(message) ? message['content'] : null;
      if (row === null || !Array.isArray(content)) return;
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (row['type'] === 'assistant' && block['type'] === 'tool_use' && (block['name'] === 'Agent' || block['name'] === 'Task')) {
          const id = stringOrNull(block['id']);
          if (id !== null) calls.add(id);
        } else if (row['type'] === 'user' && block['type'] === 'tool_result') {
          const id = String(block['tool_use_id']);
          if (!calls.delete(id)) continue;
          const outcome = row['toolUseResult'];
          const status = isRecord(outcome) ? outcome['status'] : null;
          const agentId = isRecord(outcome) ? stringOrNull(outcome['agentId']) : null;
          if (block['is_error'] === true || agentId === null) continue;
          if (status !== 'async_launched' && status !== 'teammate_spawned') continue;
          launched.set(id, { callId: id, agentId, at: Date.parse(String(row['timestamp'])) });
        }
      }
    },
    done() {
      return [...launched.values()].filter((agent) => !ended.has(agent.callId));
    },
  };
}

/**
 * Whether a background subagent still works: it wrote to its own file, or was launched,
 * within {@link SUBAGENT_FRESH_MS} (the window the chat's own subagents block uses).
 */
async function stillWorking(agent: LaunchedAgent, subagents: string, now: number): Promise<boolean> {
  const written = await stat(join(subagents, `agent-${agent.agentId}.jsonl`))
    .then((found) => found.mtimeMs)
    .catch(() => 0);
  const last = Math.max(written, Number.isFinite(agent.at) ? agent.at : 0);
  return last > 0 && now - last <= SUBAGENT_FRESH_MS;
}

/**
 * How many things each chat has running in the background now, for the thread list's mark:
 * its background tasks and the background subagents still working. Only the chats whose
 * Claude Code process is alive are read, so a list of hundreds reads a handful of transcripts
 * at most. A chat with none is left out of the map.
 */
export async function liveBackground(
  chats: readonly BackgroundCandidate[],
  where: { projects: string; sessions: string; now: number }
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const live = await liveClaudeSessions(where.sessions);
  const reading = chats.filter((chat) => live.has(chat.id));
  if (reading.length === 0) return counts;
  let folders: string[] | null = null;
  await Promise.all(
    reading.map(async (chat) => {
      const name = `${chat.id}.jsonl`;
      const candidates = chat.transcriptPath !== null && chat.transcriptPath.endsWith(`/${name}`) ? [chat.transcriptPath] : [];
      folders ??= await readdir(where.projects).catch(() => []);
      candidates.push(...folders.map((folder) => join(where.projects, folder, name)));
      for (const path of candidates) {
        if (!(await stat(path).then((found) => found.isFile()).catch(() => false))) continue;
        const tasks = backgroundTally();
        const agents = launchedAgentTally();
        const read = await (async () => {
          for await (const line of lines(path)) {
            tasks.line(line);
            agents.line(line);
          }
          return true;
        })().catch(() => false);
        if (!read) return;
        const subagents = join(dirname(path), chat.id, 'subagents');
        const working = await Promise.all(agents.done().map((agent) => stillWorking(agent, subagents, where.now)));
        const count = tasks.done(where.now).length + working.filter(Boolean).length;
        if (count > 0) counts.set(chat.id, count);
        return;
      }
    })
  );
  return counts;
}

/** Whether a process is alive: signal 0 checks without sending anything. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Another user's process is alive too, just not ours to signal.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The ids of the Claude Code sessions whose process is running now, from
 * `<claude dir>/sessions/<pid>.json`. Empty when the folder is missing or unreadable.
 */
export async function liveClaudeSessions(sessionsDir: string): Promise<Set<string>> {
  const live = new Set<string>();
  let names: string[];
  try {
    names = await readdir(sessionsDir);
  } catch {
    return live;
  }
  await Promise.all(
    names
      .filter((name) => /^\d+\.json$/.test(name))
      .map(async (name) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(await readFile(join(sessionsDir, name), 'utf8'));
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        const pid = parsed['pid'];
        const sessionId = stringOrNull(parsed['sessionId']);
        if (sessionId === null || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
        // The file is named for its process: a file whose pid disagrees is not trusted.
        if (name !== `${pid}.json`) return;
        if (alive(pid)) live.add(sessionId);
      })
  );
  return live;
}
