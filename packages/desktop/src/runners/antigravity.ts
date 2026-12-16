// Antigravity CLI (`agy`), run headless from the Threads page. Google's CLI for people
// who sign in with a Google AI Pro or Ultra plan, which Gemini CLI no longer takes.
//
// `agy -p <text> --output-format stream-json [--conversation <id>] [--model <m>] <mode>`.
// A new chat has no id until Antigravity says it: `--conversation` only resumes a chat
// it already has ("conversation <id> not found" for any other), and the `init` line
// carries `conversation_id`. Its lines (agy 1.5.31, read off real runs):
// - `{event:"init", conversation_id, init:{model, cwd, tools, permission_mode}}`
// - `{event:"step_update", step_update:{conversation_id, step_index, state, step_type, ...}}`,
//   one step at a time: `user_input`; `agent_response` (`text_delta` chunks while
//   `ACTIVE`, the last chunk and `usage` on `DONE`); `tool` (`tool_name` and
//   `tool_info:{name, parameters, output | error}`, `ACTIVE` then `DONE` or `ERROR`).
// - `{event:"result", result:{conversation_id, status:"SUCCESS"|"ERROR", response, error?,
//   usage, denied_actions?:[{action, display_name}]}}`, the last line. A failure (an
//   unknown model, a chat it does not have) is a `result` with `status:"ERROR"` and
//   `error`, then exit 1.
//
// Headless, Antigravity cannot ask: a tool the mode does not allow is denied, the run still
// ends `SUCCESS`, and `denied_actions` names what it was not allowed to do.

import { dirname } from 'node:path';

import type { RunMode, UsageTokens } from '../bridge.js';
import type { CheckedSend } from '../thread-runs.js';
import {
  detailFrom,
  isObject,
  modelArgs,
  parseObjectLine,
  savedEvent,
  stringField,
  toolEvent,
  type Runner,
  type RunnerEvent,
} from './shared.js';

/**
 * Antigravity's flags for each mode (`agy --help`: `--mode accept-edits|auto|plan`,
 * `--dangerously-skip-permissions`). With no flag a headless run reads and answers,
 * and is denied every edit and command (it cannot ask): "look only". Plan mode reads,
 * then writes its plan into its own folder (`~/.gemini/antigravity-cli/brain/`), so a
 * plain question there comes back as a plan; it is kept for "plan first".
 */
const ANTIGRAVITY_MODE_ARGS: Readonly<Record<RunMode, readonly string[]>> = {
  ask: [],
  plan: ['--mode', 'plan'],
  edits: ['--mode', 'accept-edits'],
  full: ['--dangerously-skip-permissions'],
};

/**
 * The words after `agy`. The message is the value of `-p`, right after it, so a
 * message that starts with `-` is never read as a flag.
 */
export function antigravityArgs(send: CheckedSend): string[] {
  return [
    '-p',
    send.text,
    '--output-format',
    'stream-json',
    ...(send.newChat ? [] : ['--conversation', send.id]),
    ...modelArgs('--model', send.model),
    ...ANTIGRAVITY_MODE_ARGS[send.mode],
    // No image flag: the message says where each image is, and its folder joins the
    // workspace so Antigravity's own file reader may open it.
    ...[...new Set(send.images.map((path) => dirname(path)))].flatMap((dir) => ['--add-dir', dir]),
  ];
}

/** What reading Antigravity's lines remembers between them. */
export interface AntigravityLineState {
  /** The assistant's words so far in the step now growing, and that step's index. */
  text: string;
  step: number | null;
  /** Tool steps whose line went out already (on `ACTIVE`), so `DONE` does not repeat it. */
  shown: Set<number>;
  /** The model the init line named, or '' when it named none. */
  model: string;
  /** The last error a step or the result said: what a failure says. */
  lastError: string;
}

export const newAntigravityLineState = (): AntigravityLineState => ({
  text: '',
  step: null,
  shown: new Set(),
  model: '',
  lastError: '',
});

const textKey = (step: number): string => `antigravity:${step}`;

/** The words of the step now growing, as one event in place of its chunks. */
export function flushAntigravityText(state: AntigravityLineState): RunnerEvent[] {
  const { text, step } = state;
  state.text = '';
  state.step = null;
  if (step === null || text === '') return [];
  // Only spaces: the chunks the page has go, and nothing takes their place.
  return [{ kind: 'text', text: text.trim() === '' ? '' : text, replaces: [textKey(step)] }];
}

/** What a person calls Antigravity's built-in tools (the names its steps carry). */
const ANTIGRAVITY_TOOL_NAME: Readonly<Record<string, string | null>> = {
  run_command: 'Shell',
  read_file: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  sed_file: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  list_dir: 'List',
  find_by_name: 'Glob',
  grep_search: 'Grep',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
  // A subagent it starts (`invoke_subagent`, with its `Role`): "Ran 4 agents", as Claude Code's
  // Agent calls read. The subagents block shows what each did once the chat is read.
  invoke_subagent: 'Agent',
  // Its own bookkeeping, not work the person needs to see.
  manage_task: null,
  finish: null,
  wait: null,
  wait_5_seconds: null,
  command_status: null,
};

const ANTIGRAVITY_DETAIL_KEYS = ['CommandLine', 'Path', 'AbsolutePath', 'DirectoryPath', 'Pattern', 'Query', 'SearchPath', 'Url', 'Role'];

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

/**
 * The tokens a `result` line's `usage` says, or null when it carries none. Its
 * `input_tokens` leave out the cache reads (a turn's input plus its cache reads is the
 * whole prompt), and `output_tokens` take in the thinking.
 */
export function antigravityUsage(value: unknown): UsageTokens | null {
  if (!isObject(value)) return null;
  const tokens = {
    input: count(value['input_tokens']),
    output: count(value['output_tokens']),
    cacheRead: count(value['cache_read_tokens']),
    cacheWrite: 0,
  };
  return tokens.input + tokens.output + tokens.cacheRead > 0 ? tokens : null;
}

/** What the run was not allowed to do in this mode, as one line for the page; '' when nothing. */
export function deniedLine(denied: unknown): string {
  if (!Array.isArray(denied)) return '';
  const names = [
    ...new Set(
      denied
        .filter(isObject)
        .map((each) => stringField(each, 'display_name') || stringField(each, 'action'))
        .filter((name) => name !== '')
    ),
  ];
  if (names.length === 0) return '';
  return `Antigravity was not allowed to use ${names.join(', ')} in this mode. Pick a mode that allows it and send again.`;
}

/** A tool step, read: its line once, and what Harbor answered when it was a save. */
function readToolStep(step: Record<string, unknown>, index: number, state: AntigravityLineState): RunnerEvent[] {
  const info = isObject(step['tool_info']) ? step['tool_info'] : {};
  const toolName = stringField(step, 'tool_name') || stringField(info, 'name');
  const stepState = stringField(step, 'state');
  const events: RunnerEvent[] = [...flushAntigravityText(state)];
  const known = ANTIGRAVITY_TOOL_NAME[toolName];
  const call = String(index);
  if (toolName !== '' && known !== null && !state.shown.has(index)) {
    state.shown.add(index);
    const name = known ?? toolName;
    events.push(toolEvent(name, detailFrom(name, info['parameters'], ANTIGRAVITY_DETAIL_KEYS), info['parameters'], call));
  }
  if (stepState === 'DONE') events.push(...savedEvent(call, info['output'] ?? ''));
  if (stepState === 'ERROR') events.push(...savedEvent(call, ''));
  return events;
}

/**
 * One line of `agy --output-format stream-json`, read: the session id, the assistant's
 * words (each chunk as it comes, then the whole at the step's end), each tool it uses,
 * what the turn used, and the result.
 */
export function readAntigravityLine(line: string, state: AntigravityLineState): RunnerEvent[] {
  const parsed = parseObjectLine(line);
  if (parsed === null) return [];
  switch (parsed['event']) {
    case 'init': {
      const init = isObject(parsed['init']) ? parsed['init'] : {};
      state.model = stringField(init, 'model');
      const sessionId = stringField(parsed, 'conversation_id');
      return sessionId === '' ? [] : [{ kind: 'session', sessionId }];
    }
    case 'step_update': {
      const step = isObject(parsed['step_update']) ? parsed['step_update'] : null;
      if (step === null || typeof step['step_index'] !== 'number') return [];
      const index = step['step_index'];
      const type = stringField(step, 'step_type');
      if (type === 'tool') return readToolStep(step, index, state);
      if (type !== 'agent_response') return [];
      const events: RunnerEvent[] = state.step !== null && state.step !== index ? flushAntigravityText(state) : [];
      const chunk = stringField(step, 'text_delta');
      if (chunk !== '') {
        state.step = index;
        state.text += chunk;
        events.push({ kind: 'text-delta', key: textKey(index), text: chunk });
      }
      if (stringField(step, 'state') === 'DONE') events.push(...flushAntigravityText(state));
      return events;
    }
    case 'result': {
      const result = isObject(parsed['result']) ? parsed['result'] : {};
      const events = flushAntigravityText(state);
      const tokens = antigravityUsage(result['usage']);
      if (tokens !== null) events.push({ kind: 'usage', tokens, model: state.model === '' ? null : state.model });
      if (stringField(result, 'status') === 'SUCCESS') {
        const denied = deniedLine(result['denied_actions']);
        if (denied !== '') events.push({ kind: 'text', text: denied });
        return [...events, { kind: 'done', ok: true }];
      }
      const error = stringField(result, 'error').trim();
      if (error !== '') state.lastError = error;
      return [...events, { kind: 'done', ok: false, error: antigravityError(error) }];
    }
    default:
      return [];
  }
}

/**
 * `--conversation <id>` for a chat Antigravity does not have (1.5.32: "failed to send
 * message: not_found: trajectory not found: <id>: not found"): it never started, or
 * Antigravity no longer keeps it.
 */
const NO_SUCH_CHAT = /trajectory not found|conversation \S+ not found/i;
const NO_SUCH_CHAT_SAID =
  'Antigravity has no saved chat under this id: it never started, or Antigravity no longer keeps it. Send your message from New chat to start it again.';

/**
 * A failure in plain words. An unknown model lists every model after it, so only its
 * first line is kept; anything else is said as Antigravity said it.
 */
export function antigravityError(error: string): string {
  if (error === '') return 'Antigravity stopped: the run failed.';
  if (NO_SUCH_CHAT.test(error)) return NO_SUCH_CHAT_SAID;
  const first = error.split('\n')[0]?.trim() ?? '';
  if (/invalid model selection/i.test(first)) {
    return 'Antigravity does not know this model. Pick another one from the list, then send again.';
  }
  return first;
}

/**
 * Antigravity signed out says "Please sign in" (`agy models`, 1.5.31). Harbor never signs
 * in for the person: it says how.
 */
export function antigravityRefusal(printed: string): string | null {
  if (NO_SUCH_CHAT.test(printed)) return NO_SUCH_CHAT_SAID;
  if (!/sign in|signed out|not signed in|login required/i.test(printed)) return null;
  return 'Antigravity is not signed in. Run `agy` in a terminal once and sign in with your Google account, then send again.';
}

export const ANTIGRAVITY_RUNNER: Runner = {
  binary: 'agy',
  args: antigravityArgs,
  takesPageId: false,
  // Its chat keeps the path, not the image: Harbor keeps a copy the chat can show later.
  keepsNoImages: true,
  // `agy -p` ends the commands its run_command tool started when it exits (a
  // `sleep` it started was gone with it, a `nohup … &` one was not).
  endsCommandsWithTurn: true,
  refusal: antigravityRefusal,
  reader: () => {
    const state = newAntigravityLineState();
    return {
      read: (line) => readAntigravityLine(line, state),
      lastError: () => state.lastError,
      // Words that came before an exit with no result still reach the page.
      exited: () => flushAntigravityText(state),
    };
  },
};
