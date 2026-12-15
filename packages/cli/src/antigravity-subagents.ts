// The subagents an Antigravity CLI (`agy`) chat started with its `invoke_subagent` tool, for
// the Threads page's subagents block, read from Antigravity's own folder
// (`~/.gemini/antigravity-cli/brain/`, agy 1.5.31). Each chat has a folder there, its
// subagents included, and in its `.system_generated/`:
// - `subagents/<id>.json`, one per subagent the chat started: `conversationId`,
//   `subagentDescriptor: {typeName, role}` ("research", "SEO Mechanisms Auditor"), `state`
//   (`SUBAGENT_STATE_ALIVE`) and `spawnStepIndex`, the chat's step that started it;
// - `messages/<id>.json`, the messages it was sent: `{sender, recipient, timestamp,
//   content}`. A subagent's first from its chat is what it was sent to do; the chat's
//   from a subagent is that subagent's answer;
// - `logs/transcript.jsonl`, one step per line (`step_index`, `type`, `created_at`, and on a
//   `PLANNER_RESPONSE` its `tool_calls: [{name, args}]`, each arg JSON-encoded). The chat's
//   own `USER_INPUT` steps say which of the person's messages a subagent's turn began at.
//
// Reads only. A folder this reader does not know is said as no subagents, not guessed at.

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  SUBAGENT_ANSWER_MAX,
  SUBAGENT_FRESH_MS,
  SUBAGENT_STEPS_MAX,
  SUBAGENTS_MAX,
  type FoundSubagent,
  type ThreadSubagentStep,
} from './commands/thread-subagents.js';

/** A subagent as read here, with the person's message (0 for the first) whose turn started it. */
export interface AntigravitySubagent extends FoundSubagent {
  /** Which of the person's messages, counted from 0, its turn began at; null when unknown. */
  readonly turn: number | null;
}

/** A chat id as Antigravity writes it: safe as a folder name. */
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The longest file read here: a transcript past it is not this reader's to parse. */
const FILE_MAX = 20 * 1024 * 1024;

/** The most characters a step's detail keeps. */
const DETAIL_MAX = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    if ((await stat(path)).size > FILE_MAX) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function readJson(path: string): Promise<unknown> {
  const text = await readText(path);
  return text === null ? null : parse(text);
}

/** A folder's `.json` files, by name; empty when there is no folder. */
async function jsonFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

/** One message Antigravity filed between a chat and its subagent. */
interface Message {
  readonly sender: string;
  readonly at: string | null;
  readonly content: string;
}

async function messagesIn(dir: string): Promise<Message[]> {
  const read = await Promise.all((await jsonFiles(dir)).map((name) => readJson(join(dir, name))));
  return read.filter(isRecord).map((each) => ({
    sender: str(each['sender']),
    at: isoOf(each['timestamp']),
    content: str(each['content']),
  }));
}

function isoOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** A transcript's lines, parsed; empty when there is none. */
async function transcript(brain: string, id: string): Promise<Record<string, unknown>[]> {
  const text = await readText(join(brain, id, '.system_generated', 'logs', 'transcript.jsonl'));
  if (text === null) return [];
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(parse)
    .filter(isRecord);
}

/** Antigravity's tool names as the page knows them (the names the desktop app's live run gives). */
const STEP_NAME: Readonly<Record<string, string | null>> = {
  run_command: 'Shell',
  read_file: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  list_dir: 'List',
  find_by_name: 'Glob',
  grep_search: 'Grep',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
  invoke_subagent: 'Agent',
  // Its own bookkeeping, not work the person needs to see.
  update_steps: null,
  manage_task: null,
  send_message: null,
  finish: null,
  wait: null,
  command_status: null,
};

const DETAIL_KEYS = ['CommandLine', 'Path', 'AbsolutePath', 'DirectoryPath', 'Pattern', 'Query', 'SearchPath', 'Url', 'Role'];

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= DETAIL_MAX ? line : `${line.slice(0, DETAIL_MAX - 1).trimEnd()}…`;
}

/** An arg as the transcript keeps it: JSON-encoded (`"\"/src/app.ts\""`), read back to its value. */
function argValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  const decoded = parse(value);
  return typeof decoded === 'string' ? decoded : value;
}

/** The tool calls a subagent's transcript holds, oldest first. */
export function stepsOf(lines: readonly Record<string, unknown>[]): ThreadSubagentStep[] {
  const steps: ThreadSubagentStep[] = [];
  for (const line of lines) {
    const calls = line['tool_calls'];
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (!isRecord(call)) continue;
      const tool = str(call['name']);
      const name = STEP_NAME[tool];
      if (tool === '' || name === null) continue;
      const args = isRecord(call['args']) ? call['args'] : {};
      const key = DETAIL_KEYS.find((each) => argValue(args[each]).trim() !== '');
      steps.push({ name: name ?? tool, detail: key === undefined ? '' : oneLine(argValue(args[key])) });
    }
  }
  return steps;
}

/** How many of the person's messages came before `step` in the chat's transcript; null when it says none. */
export function turnBefore(lines: readonly Record<string, unknown>[], step: unknown): number | null {
  if (typeof step !== 'number') return null;
  const inputs = lines.filter((line) => line['type'] === 'USER_INPUT' && typeof line['step_index'] === 'number');
  const before = inputs.filter((line) => (line['step_index'] as number) < step).length;
  return before === 0 ? null : before - 1;
}

function answerOf(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return trimmed.length <= SUBAGENT_ANSWER_MAX ? trimmed : `${trimmed.slice(0, SUBAGENT_ANSWER_MAX).trimEnd()}…`;
}

/** What a subagent was sent to do, in a few words: the first line of its brief. */
function briefOf(text: string): string {
  const first = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '');
  return first === undefined ? '' : oneLine(first);
}

async function modifiedAt(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The subagents Antigravity chat `chatId` started, oldest first, from `home`
 * (`~/.gemini/antigravity-cli`). `done` once its answer reached the chat; `running` while
 * Antigravity calls it alive and its transcript moved in the last {@link SUBAGENT_FRESH_MS};
 * `stopped` otherwise. Empty when the chat started none or the folder is not one this
 * reader knows.
 */
export async function antigravitySubagents(home: string, chatId: string, now: number = Date.now()): Promise<AntigravitySubagent[]> {
  if (!CHAT_ID.test(chatId)) return [];
  const brain = join(home, 'brain');
  const own = join(brain, chatId, '.system_generated');
  const descriptors = (await Promise.all((await jsonFiles(join(own, 'subagents'))).map((name) => readJson(join(own, 'subagents', name))))).filter(
    isRecord
  );
  if (descriptors.length === 0) return [];
  const [answers, chatLines] = await Promise.all([messagesIn(join(own, 'messages')), transcript(brain, chatId)]);
  const found = await Promise.all(
    descriptors.map(async (descriptor): Promise<AntigravitySubagent | null> => {
      const id = str(descriptor['conversationId']);
      if (!CHAT_ID.test(id)) return null;
      const kind = isRecord(descriptor['subagentDescriptor']) ? descriptor['subagentDescriptor'] : {};
      const [briefs, lines, movedAt] = await Promise.all([
        messagesIn(join(brain, id, '.system_generated', 'messages')),
        transcript(brain, id),
        modifiedAt(join(brain, id, '.system_generated', 'logs', 'transcript.jsonl')),
      ]);
      const brief = briefs.find((message) => message.sender === chatId) ?? null;
      const answer = answers.filter((message) => message.sender === id).at(-1) ?? null;
      const startedAt = brief?.at ?? isoOf(lines[0]?.['created_at']);
      const alive = str(descriptor['state']).endsWith('ALIVE');
      const fresh = movedAt !== null && now - movedAt <= SUBAGENT_FRESH_MS;
      const status = answer !== null ? 'done' : alive && fresh ? 'running' : 'stopped';
      const endedAt = answer?.at ?? null;
      const steps = stepsOf(lines);
      const role = str(kind['role']).trim();
      return {
        id,
        agentId: id,
        description: briefOf(brief?.content ?? ''),
        type: str(kind['typeName']).trim() || 'general-purpose',
        name: role === '' ? null : role,
        background: false,
        status,
        startedAt,
        endedAt,
        durationMs: startedAt !== null && endedAt !== null ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null,
        steps: steps.length,
        lastStep: steps.at(-1) ?? null,
        recentSteps: steps.slice(-SUBAGENT_STEPS_MAX),
        answer: answer === null ? null : answerOf(answer.content),
        turn: turnBefore(chatLines, descriptor['spawnStepIndex']),
      };
    })
  );
  return found
    .filter((agent): agent is AntigravitySubagent => agent !== null)
    .sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
    .slice(-SUBAGENTS_MAX);
}
