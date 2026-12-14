// OpenCode (`opencode`), run headless from the Threads page.
//
// `opencode run --format json [--session=<id>] [--model <provider/model>] <mode>`,
// with the message on stdin. On stdin because `opencode run` wraps every word that
// has a space in quotes before it sends it; piped input goes as typed. It takes its
// folder from $PWD, so the run starts in the chat's folder with PWD set to it
// (`spawn` in thread-runs.ts). Not `--dir`: 1.x had it, 2.x refuses it
// ("Unrecognized flag: --dir"), and $PWD works in both.
// Its lines (`emit` in packages/opencode/src/cli/cmd/run.ts, v1.19.6) each carry
// `sessionID`: `step_start`, `step_finish`, `text` (a whole text part), `tool_use`
// (a tool part that completed or failed), `reasoning` and `error`. There is no
// end line: it exits 0 when the session goes idle, and 1 after an error.
//
// Images: `--file=<path>` per image, so the image is a part of the message in
// OpenCode's own database (`-f, --file` "file(s) to attach to message" in 1.x
// `cli/cmd/run.ts`; in 2.x `Flag.String("file")`, "File to attach to the message", in
// packages/cli/src/commands/commands.ts, read by `prepareFile` in
// packages/cli/src/run/run.ts into a `data:` attachment, anomalyco/opencode 2.5.1 at
// f63e272). The message still names each image on a line of its own (`withImagePaths`),
// the copy Harbor keeps, which is how `harbor thread` finds it again.

import type { RunMode } from '../bridge.js';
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
 * OpenCode's flags for each mode. `--agent plan` is its built-in agent that denies
 * every edit tool; with no flag its default agent runs with the person's
 * permissions; `--auto` approves every permission not explicitly denied. Neither
 * of the first two stops its shell, which OpenCode allows by default.
 */
const OPENCODE_MODE_ARGS: Readonly<Record<RunMode, readonly string[]>> = {
  ask: ['--agent', 'plan'],
  edits: [],
  full: ['--auto'],
  plan: ['--agent', 'plan'],
};

/** The words after `opencode`: the chat `id` resumed, or a new chat, in the chat's folder. The message goes on stdin. */
export function opencodeArgs(send: CheckedSend): string[] {
  return [
    'run',
    '--format',
    'json',
    ...(send.newChat ? [] : [`--session=${send.id}`]),
    ...modelArgs('--model', send.model),
    ...OPENCODE_MODE_ARGS[send.mode],
    // Joined, so a path is never read as the message.
    ...send.images.map((path) => `--file=${path}`),
  ];
}

/** What OpenCode reads on stdin: the message, as typed. */
export const opencodeStdin = (send: CheckedSend): string => send.text;

/** What reading OpenCode's lines remembers between them. */
export interface OpenCodeLineState {
  /** The session id went out already. */
  sessionSaid: boolean;
  /** The last `error` line's message: what a failure says. */
  lastError: string;
}

export const newOpenCodeLineState = (): OpenCodeLineState => ({ sessionSaid: false, lastError: '' });

/** What a person calls OpenCode's built-in tools. Its to-do list is not a tool line. */
const OPENCODE_TOOL_NAME: Readonly<Record<string, string | null>> = {
  bash: 'Shell',
  // 2.x calls its shell tool "shell".
  shell: 'Shell',
  read: 'Read',
  edit: 'Edit',
  multiedit: 'Edit',
  patch: 'Edit',
  write: 'Write',
  glob: 'Glob',
  grep: 'Grep',
  list: 'List',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  task: 'Task',
  todowrite: null,
  todoread: null,
};

const OPENCODE_DETAIL_KEYS = ['command', 'filePath', 'path', 'pattern', 'url', 'query', 'description'];

/**
 * The words of an OpenCode error. 1.x prints `{ name, data: { message } }`;
 * 2.x prints `{ type, message }`. The message comes first, then the name or type.
 */
function opencodeError(error: unknown): string {
  if (!isObject(error)) return '';
  const data = error['data'];
  return (
    (isObject(data) ? stringField(data, 'message').trim() : '') ||
    stringField(error, 'message').trim() ||
    stringField(error, 'name').trim() ||
    stringField(error, 'type').trim()
  );
}

/**
 * One line of `opencode run --format json`, read: the session id (once), each
 * whole text part, and each tool it used. An `error` is kept: its exit code says
 * whether the run failed.
 */
export function readOpenCodeLine(line: string, state: OpenCodeLineState): RunnerEvent[] {
  const parsed = parseObjectLine(line);
  if (parsed === null) return [];
  const events: RunnerEvent[] = [];
  const sessionId = stringField(parsed, 'sessionID');
  if (sessionId !== '' && !state.sessionSaid) {
    state.sessionSaid = true;
    events.push({ kind: 'session', sessionId });
  }
  const part = isObject(parsed['part']) ? parsed['part'] : {};
  switch (parsed['type']) {
    case 'text': {
      const text = stringField(part, 'text');
      if (text.trim() !== '') events.push({ kind: 'text', text });
      break;
    }
    case 'tool_use': {
      const tool = stringField(part, 'tool');
      const known = OPENCODE_TOOL_NAME[tool];
      if (tool === '' || known === null) break;
      const name = known ?? tool;
      const state = isObject(part['state']) ? part['state'] : {};
      const input = state['input'];
      const call = stringField(part, 'callID') || stringField(part, 'id');
      events.push(toolEvent(name, detailFrom(name, input, OPENCODE_DETAIL_KEYS), input, call));
      // A finished call carries its output: what Harbor answered a save is read off it.
      if (state['status'] === 'completed') events.push(...savedEvent(call, state['output']));
      if (state['status'] === 'error') events.push(...savedEvent(call, ''));
      break;
    }
    case 'error': {
      const message = opencodeError(parsed['error']);
      if (message !== '') state.lastError = message;
      break;
    }
    default:
      break;
  }
  return events;
}

export const OPENCODE_RUNNER: Runner = {
  binary: 'opencode',
  args: opencodeArgs,
  stdin: opencodeStdin,
  takesPageId: false,
  keepsNoImages: true,
  reader: () => {
    const state = newOpenCodeLineState();
    return {
      read: (line) => readOpenCodeLine(line, state),
      lastError: () => state.lastError,
      // Its only "done" is a clean exit: idle, and no error on the way.
      exited: (code) => (code === 0 && state.lastError === '' ? [{ kind: 'done', ok: true }] : []),
    };
  },
};
