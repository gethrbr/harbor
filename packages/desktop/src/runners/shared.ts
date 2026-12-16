// What every agent runner under runners/ shares: the events one output line can
// say, how a runner describes itself to `ThreadRuns`, and the small readers each
// one uses. Nothing here runs anything; `thread-runs.ts` spawns the agent.

import type { HarborSave, HarborSaveResult, RunEffort, UsageTokens } from '../bridge.js';
import type { CheckedSend } from '../thread-runs.js';

/** The most a tool line says (as `MAX_TOOL_DETAIL` in thread-runs.ts). */
const MAX_DETAIL = 200;

/** What one output line says the page should see, in order (the same shape as thread-runs.ts reads). */
export type RunnerEvent =
  | { kind: 'session'; sessionId: string }
  /** Finished words; `replaces` names the growing words they are the whole of (see `ThreadRunEvent`). */
  | { kind: 'text'; text: string; replaces?: string[] }
  /** Words as the agent writes them, added to the growing words named `key`. */
  | { kind: 'text-delta'; key: string; text: string }
  /** A tool the agent used; `saved` when it is Harbor's save tool (`harborSaveOf`). */
  | { kind: 'tool'; name: string; detail: string; saved?: HarborSave }
  /** What Harbor answered the save named `call` (`harborSaveResult`). */
  | ({ kind: 'harbor-saved'; call: string } & HarborSaveResult)
  /**
   * The tokens one turn used, as the agent's own stream said them, for an agent whose
   * chat files keep no count (Cursor). Kept by `ThreadRuns`, never shown as words.
   */
  | { kind: 'usage'; tokens: UsageTokens; model: string | null }
  | { kind: 'done'; ok: boolean; error?: string };

/** A fresh reader for one run. */
export interface RunnerReader {
  read: (line: string) => RunnerEvent[];
  /** The last error the agent printed: what a failure says when the run does not. */
  lastError: () => string;
  /**
   * How the run ended when the agent exited without a line that says so: a clean
   * exit is a finished run for an agent whose only "done" is its exit code.
   */
  exited?: (code: number | null) => RunnerEvent[];
}

/** How one more agent is run: its binary's name, its words, and how its output reads. */
export interface Runner {
  /** The binary looked for on the PATH (absolute folders only). */
  binary: string;
  args: (send: CheckedSend) => string[];
  reader: () => RunnerReader;
  /** True when a new chat takes the page's id as its own (`--session-id <id>`), so the page hears it at once. */
  takesPageId: boolean;
  /** What the agent reads on stdin, when the message goes there instead of in its words. */
  stdin?: (send: CheckedSend) => string;
  /**
   * True when the agent takes image files itself (its `args` pass `send.images`); else
   * `ThreadRuns` adds a line per image to the message saying where the file is.
   */
  seesImages?: boolean;
  /**
   * True when the agent keeps no copy of an image it was handed (Cursor, OpenCode): the
   * image is kept in Harbor's own folder (`KeptImages`) and the message names that copy,
   * so the chat can still show it after the run.
   */
  keepsNoImages?: boolean;
  /** No plan mode of its own Harbor has checked: in plan mode its message ends with a line asking for a plan. */
  plansByNote?: boolean;
  /**
   * The agent's process exits when its answer ends and takes every command it started
   * with it (checked for Antigravity: a dev server it starts dies a second later). Its
   * run gets `ONE_TURN_ENV`, so Harbor's prompt hook tells it to start what must keep
   * running detached.
   */
  endsCommandsWithTurn?: boolean;
  /**
   * A refusal this agent prints that Harbor knows, said in plain words: what went wrong
   * and what the person can do. Given what the agent printed (its last error and the end
   * of its stderr); null when it is not one.
   */
  refusal?: (printed: string) => string | null;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const stringField = (value: Record<string, unknown>, key: string): string =>
  typeof value[key] === 'string' ? value[key] : '';

/** One line of JSON as an object, or null when it is not one. */
export function parseObjectLine(line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return isObject(parsed) ? parsed : null;
}

/** One short line: spaces folded, at most 200 characters. */
export function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= MAX_DETAIL ? line : `${line.slice(0, MAX_DETAIL - 3)}...`;
}

/** The first of `keys` in `input` that holds words, on one short line; else the tool's name. */
export function detailFrom(name: string, input: unknown, keys: readonly string[]): string {
  const fields = isObject(input) ? input : {};
  const found = keys.map((key) => fields[key]).find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return oneLine(found ?? name);
}

/**
 * Harbor's tool that saves a learning, however an agent names it: Claude Code's
 * `mcp__harbor__harbor_record_learning`, Codex's and Copilot's `harbor_record_learning`,
 * OpenCode's `harbor_harbor_record_learning`.
 */
export function isHarborSaveTool(name: string): boolean {
  return /(^|_)harbor_record_learning$/i.test(name.trim());
}

/** A tool's input as an object: some agents send it as JSON text. */
function inputObject(input: unknown): Record<string, unknown> {
  if (isObject(input)) return input;
  if (typeof input !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(input);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** What the agent asked Harbor to save, read off the save tool's input; null for any other tool. */
export function harborSaveOf(name: string, input: unknown, call: string): HarborSave | null {
  if (!isHarborSaveTool(name)) return null;
  const fields = inputObject(input);
  const text = typeof fields['content'] === 'string' ? fields['content'].trim() : '';
  if (text === '') return null;
  const type = typeof fields['kind'] === 'string' ? fields['kind'].trim().toUpperCase() : '';
  return { call: call === '' ? null : call, text, type: type === '' ? null : type };
}

/** A tool line, with what it saves when it is Harbor's save tool. */
export function toolEvent(name: string, detail: string, input: unknown, call: string): RunnerEvent {
  const saved = harborSaveOf(name, input, call);
  return saved === null ? { kind: 'tool', name, detail } : { kind: 'tool', name, detail, saved };
}

/** A tool's result as text: words, a list of text blocks, or an object holding either. */
export function toolResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.map(toolResultText).join('\n');
  if (!isObject(result)) return '';
  if (typeof result['text'] === 'string') return result['text'];
  return toolResultText(result['text'] ?? result['content'] ?? result['output'] ?? result['result'] ?? result['success']);
}

/** The id Harbor's save reply gives: `Recorded as #lrn_002d`, `(pref_abc)`. */
const SAVED_REF = /(?:^|[^A-Za-z0-9_])((?:lrn|pref)_[A-Za-z0-9]{1,32})\b/;

/**
 * What Harbor answered a save, read off its reply (`mcp-server/src/tools/record-learning.ts`):
 * the id it gave, and whether agents get it now. A reply with no id (already known, dismissed
 * before, failed, or asking the agent to check first) saved nothing new.
 */
export function harborSaveResult(result: unknown): HarborSaveResult {
  const text = toolResultText(result);
  if (/^\s*(Failed|Not recorded|Already in Harbor)/i.test(text)) return { ref: null, live: false };
  const ref = SAVED_REF.exec(text)?.[1] ?? null;
  if (ref === null) return { ref: null, live: false };
  const live = ref.startsWith('pref_') || (/\blive now\b/i.test(text) && !/\bNOT live\b/.test(text));
  return { ref, live };
}

/**
 * Harbor's answer to one tool call, for any tool's result: `ThreadRuns` passes it on only
 * when the call was a save, so a reader need not know which calls were.
 */
export const savedEvent = (call: string, result: unknown): RunnerEvent[] =>
  call === '' ? [] : [{ kind: 'harbor-saved', call, ...harborSaveResult(result) }];

/**
 * The flags that set how hard an agent thinks, as each CLI's `--help` names them:
 * Claude Code `--effort <level>`, Codex's `model_reasoning_effort` config key,
 * Copilot `--reasoning-effort=<level>`. None for the agent's own default, and none
 * for an agent whose CLI takes no level (Cursor, Gemini CLI, OpenCode).
 */
export function effortArgs(vendor: string, effort: RunEffort | null | undefined): string[] {
  if (effort === null || effort === undefined) return [];
  if (vendor === 'claude') return ['--effort', effort];
  if (vendor === 'codex') return ['-c', `model_reasoning_effort="${effort}"`];
  if (vendor === 'copilot') return [`--reasoning-effort=${effort}`];
  return [];
}

/** The model flag and its value, or nothing for the agent's own default. */
export const modelArgs = (flag: string, model: string | null): string[] => (model === null ? [] : [flag, model]);
