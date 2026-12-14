// Cursor's agent CLI (`cursor-agent`), run headless from the Threads page.
//
// `cursor-agent -p --output-format stream-json --stream-partial-output [--resume=<id>] [--model <m>] <mode> -- <text>`.
// A new chat has no id until Cursor says it: the `system`/`init` line carries
// `session_id`. Its lines (from the CLI's own stream-json writer, 2026.04 and
// 2026.10): `system`/`init`, `user` (the prompt echoed), `assistant` (whole text
// segments, flushed before each tool call and the result), `thinking`,
// `tool_call` (`started` and `completed`, one `call_id`), and `result`. A failure
// prints to stderr and exits non-zero, with no `result` line.
//
// Tokens: Cursor's own chat files record none, but its `result` line carries
// `usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }` when the
// turn reported any, summed over the run's turns, with `inputTokens` already less the
// cache reads and writes (its `turnEnded` handler: `Math.max(inputTokens -
// cacheReadTokens - cacheWriteTokens, 0)`). Read off the CLI's bundle, 2026.04.16
// (`7434.index.js`) and 2026.10.22 (`8008.index.js`): `{type:"result",subtype:"success",
// ...,session_id,request_id,...ae?{usage:ae}:{}}`. Its init line names the model
// (`model: <display name>`). It says nothing of the context window or how the person
// pays, so those stay unknown.

import type { RunMode } from '../bridge.js';
import type { CheckedSend } from '../thread-runs.js';
import type { UsageTokens } from '../bridge.js';
import {
  detailFrom,
  isObject,
  modelArgs,
  oneLine,
  parseObjectLine,
  savedEvent,
  stringField,
  toolEvent,
  type Runner,
  type RunnerEvent,
} from './shared.js';

/**
 * Cursor's flags for each mode. `--mode ask` is its read-only Q&A mode; with no
 * flag, print mode writes files but runs only the shell commands the person
 * allowed; `--force` runs every command not explicitly denied.
 */
const CURSOR_MODE_ARGS: Readonly<Record<RunMode, readonly string[]>> = {
  ask: ['--mode', 'ask'],
  edits: [],
  full: ['--force'],
  // "plan: read-only/planning (analyze, propose plans, no edits)" (`cursor-agent --help`).
  plan: ['--mode', 'plan'],
};

/** The words after `cursor-agent`: the chat `id` resumed, or a new chat in the folder it runs in. The message comes last, after `--`. */
export function cursorArgs(send: CheckedSend): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    // "Stream partial output as individual text deltas (only works with --print and
    // stream-json format)" (`cursor-agent --help`, 2026.04.16).
    '--stream-partial-output',
    ...(send.newChat ? [] : [`--resume=${send.id}`]),
    ...modelArgs('--model', send.model),
    ...CURSOR_MODE_ARGS[send.mode],
    '--',
    send.text,
  ];
}

/** What reading Cursor's lines remembers between them. */
export interface CursorLineState {
  /** Tool calls whose line went out already (on `started`), so `completed` does not repeat it. */
  shown: Set<string>;
  /** The model the init line named, or '' when it named none. */
  model: string;
  /** The words of the segment growing on the page, from its deltas. */
  segment: string;
  /** How many segments came before it: the growing words' key. */
  segments: number;
  /**
   * An `assistant` line whose words are the whole segment so far: the segment's flush,
   * unless the next line is another `assistant` line (then it was a delta that happened
   * to repeat it). Null when none waits.
   */
  held: string | null;
  /** Every delta of the run so far, joined: what the `result` line's text is made of. */
  streamed: string;
}

export const newCursorLineState = (): CursorLineState => ({
  shown: new Set(),
  model: '',
  segment: '',
  segments: 0,
  held: null,
  streamed: '',
});

/** The key the segment now growing goes by. */
const cursorKey = (state: CursorLineState): string => `cursor:${state.segments}`;

/** One delta: added to the growing segment, and to the page. */
function growCursor(state: CursorLineState, text: string): RunnerEvent[] {
  state.segment += text;
  state.streamed += text;
  return [{ kind: 'text-delta', key: cursorKey(state), text }];
}

/** The segment's whole words, in place of its deltas (plain words when none came), and the next segment begun. */
function endCursorSegment(state: CursorLineState, text: string): RunnerEvent[] {
  const grew = state.segment !== '';
  const key = cursorKey(state);
  state.segment = '';
  state.held = null;
  if (!grew) return text.trim() === '' ? [] : [{ kind: 'text', text }];
  state.segments += 1;
  return [{ kind: 'text', text: text.trim() === '' ? '' : text, replaces: [key] }];
}

/**
 * Before a line that is not the assistant's words: a held line was the segment's flush,
 * and a tool or the result ends a segment whose flush never came.
 *
 * The one exception is a held line right before the result. Cursor's `result` text is
 * every delta of the run joined (its `Q += textDelta`), so when that text is what
 * streamed plus the held words, the held line was a delta that repeated the segment
 * ("ha" then "ha"), not its flush.
 */
function settleCursorText(state: CursorLineState, parsed: Record<string, unknown>): RunnerEvent[] {
  const type = parsed['type'];
  const held = state.held;
  if (held !== null && type === 'result' && stringField(parsed, 'result') === state.streamed + held) {
    state.held = null;
    const delta = growCursor(state, held);
    return [...delta, ...endCursorSegment(state, state.segment)];
  }
  if (held !== null) return endCursorSegment(state, held);
  if ((type === 'tool_call' || type === 'result') && state.segment !== '') return endCursorSegment(state, state.segment);
  return [];
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

/** The tokens a `result` line's `usage` says, or null when it carries none. */
export function cursorUsage(value: unknown): UsageTokens | null {
  if (!isObject(value)) return null;
  const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
  if (!keys.some((key) => typeof value[key] === 'number')) return null;
  const tokens = {
    input: count(value['inputTokens']),
    output: count(value['outputTokens']),
    cacheRead: count(value['cacheReadTokens']),
    cacheWrite: count(value['cacheWriteTokens']),
  };
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite > 0 ? tokens : null;
}

/** What a person calls each of Cursor's tools. Its to-do list is not a tool line. */
const CURSOR_TOOL_NAME: Readonly<Record<string, string | null>> = {
  shellToolCall: 'Shell',
  readToolCall: 'Read',
  editToolCall: 'Edit',
  writeToolCall: 'Write',
  deleteToolCall: 'Delete',
  grepToolCall: 'Grep',
  globToolCall: 'Glob',
  lsToolCall: 'List',
  semSearchToolCall: 'Search',
  webSearchToolCall: 'WebSearch',
  webFetchToolCall: 'WebFetch',
  taskToolCall: 'Task',
  updateTodosToolCall: null,
  readTodosToolCall: null,
};

/** The fields of a tool's `args` that say what it did, in order. */
const CURSOR_DETAIL_KEYS = ['command', 'path', 'pattern', 'globPattern', 'searchTerm', 'query', 'url', 'description'];

/** The tool line for one `tool_call` (`{ "<kind>ToolCall": { "args": {...} } }`), or null for none. */
function cursorTool(call: unknown): { name: string; detail: string; input?: unknown; result?: unknown } | null {
  if (!isObject(call)) return null;
  const kind = Object.keys(call).find((key) => key.endsWith('ToolCall'));
  if (kind === undefined) return null;
  const body = call[kind];
  const args = isObject(body) && isObject(body['args']) ? body['args'] : {};
  if (kind === 'mcpToolCall') {
    const tool = stringField(args, 'toolName') || stringField(args, 'name') || 'Tool';
    const server = stringField(args, 'providerIdentifier');
    // An MCP call's own input sits in `args.args`; its answer, once done, in `result`.
    const result = isObject(body) ? body['result'] : undefined;
    return { name: tool, detail: oneLine(server === '' ? tool : `${server} ${tool}`), input: args['args'], result };
  }
  const known = CURSOR_TOOL_NAME[kind];
  if (known === null) return null;
  const name = known ?? kind.replace(/ToolCall$/, '').replace(/^./, (first) => first.toUpperCase());
  return { name, detail: detailFrom(name, args, CURSOR_DETAIL_KEYS) };
}

/**
 * One line of `cursor-agent -p --output-format stream-json --stream-partial-output`,
 * read: the chat id, the assistant's text, its tool calls (once each), and the result.
 * Anything else (the echoed prompt, thinking, a line that is not JSON) says nothing.
 *
 * With `--stream-partial-output` each text delta is an `assistant` line of its own, and
 * the segment's whole words follow as one more `assistant` line before a tool call
 * (with `model_call_id`), a query, a retry, and the end (with neither). Read off the
 * CLI's bundle, 2026.04.16 (`7434.index.js`): a delta writes `{type:"assistant",
 * message,session_id,timestamp_ms}` and the flush `ge()` writes the same shape, so a
 * line without `model_call_id` whose words are the whole segment so far is held: it is
 * the flush when a line that is not the assistant's comes next. The deltas go to the
 * page as they come; the flush takes their place.
 */
export function readCursorLine(line: string, state: CursorLineState): RunnerEvent[] {
  const parsed = parseObjectLine(line);
  if (parsed === null) return [];
  if (parsed['type'] === 'assistant') return readCursorWords(parsed, state);
  return [...settleCursorText(state, parsed), ...readCursorOther(parsed, state)];
}

/** An `assistant` line: a delta, or the segment's flush (see `readCursorLine`). */
function readCursorWords(parsed: Record<string, unknown>, state: CursorLineState): RunnerEvent[] {
  const message = parsed['message'];
  const content = isObject(message) ? message['content'] : undefined;
  if (!Array.isArray(content)) return [];
  const text = content
    .filter(isObject)
    .filter((block) => block['type'] === 'text')
    .map((block) => stringField(block, 'text'))
    .join('');
  if (text === '') return [];
  // A held line followed by more words was a delta that repeated the segment.
  const held = state.held;
  state.held = null;
  const before = held === null ? [] : growCursor(state, held);
  if (stringField(parsed, 'model_call_id') !== '') return [...before, ...endCursorSegment(state, text)];
  if (state.segment !== '' && text === state.segment) {
    state.held = text;
    return before;
  }
  return [...before, ...growCursor(state, text)];
}

/** Any line but the assistant's words. */
function readCursorOther(parsed: Record<string, unknown>, state: CursorLineState): RunnerEvent[] {
  switch (parsed['type']) {
    case 'system': {
      if (parsed['subtype'] !== 'init') return [];
      const model = stringField(parsed, 'model').trim();
      if (model !== '') state.model = model;
      const sessionId = stringField(parsed, 'session_id');
      return sessionId === '' ? [] : [{ kind: 'session', sessionId }];
    }
    case 'tool_call': {
      const id = stringField(parsed, 'call_id');
      const tool = cursorTool(parsed['tool_call']);
      // What Harbor answered a save is read off the finished call.
      const answer = parsed['subtype'] === 'completed' && tool?.result !== undefined ? savedEvent(id, tool.result) : [];
      if (tool === null || (id !== '' && state.shown.has(id))) return answer;
      if (id !== '') state.shown.add(id);
      return [toolEvent(tool.name, tool.detail, tool.input, id), ...answer];
    }
    case 'result': {
      // What the run used goes first, kept whether or not the run ended well.
      const tokens = cursorUsage(parsed['usage']);
      const used: RunnerEvent[] = tokens === null ? [] : [{ kind: 'usage', tokens, model: state.model === '' ? null : state.model }];
      if (parsed['is_error'] !== true) return [...used, { kind: 'done', ok: true }];
      const result = stringField(parsed, 'result').trim();
      const subtype = stringField(parsed, 'subtype');
      return [
        ...used,
        { kind: 'done', ok: false, error: result || (subtype !== '' ? `Cursor stopped: ${subtype}.` : 'Cursor stopped without a reply.') },
      ];
    }
    default:
      return [];
  }
}

export const CURSOR_RUNNER: Runner = {
  binary: 'cursor-agent',
  args: cursorArgs,
  takesPageId: false,
  keepsNoImages: true,
  reader: () => {
    const state = newCursorLineState();
    return {
      read: (line) => readCursorLine(line, state),
      lastError: () => '',
      // Words still growing when it exits with no result: their whole stands.
      exited: () => (state.held !== null ? endCursorSegment(state, state.held) : state.segment !== '' ? endCursorSegment(state, state.segment) : []),
    };
  },
};
