// Gemini CLI (`gemini`), run headless from the Threads page.
//
// `gemini --output-format stream-json --resume=<id> | --session-id=<id> [--model <m>] --approval-mode=<mode> --prompt=<text>`.
// A new chat takes the page's fresh UUID as its own (`--session-id`: "Start a new
// session with a manually provided UUID"); `--resume` finds a chat by that UUID
// in the folder's own session store. Its lines (`JsonStreamEventType` in the CLI's
// bundle): `init`, `message` (the assistant's text as `delta` chunks), `tool_use`,
// `tool_result`, `error` (`severity` warning or error) and one `result`
// (`status` success or error, with `error.message`).

import { dirname } from 'node:path';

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

/** Gemini's `--approval-mode` for each mode: plan is read-only, auto_edit approves edit tools, yolo approves every tool. */
const GEMINI_APPROVAL_MODE: Readonly<Record<RunMode, string>> = {
  ask: 'plan',
  edits: 'auto_edit',
  full: 'yolo',
  plan: 'plan',
};

/**
 * The words after `gemini`. The message is the value of `--prompt=`, joined to it,
 * so a message that starts with `-` is never read as a flag.
 */
export function geminiArgs(send: CheckedSend): string[] {
  return [
    '--output-format',
    'stream-json',
    send.newChat ? `--session-id=${send.id}` : `--resume=${send.id}`,
    ...modelArgs('--model', send.model),
    `--approval-mode=${GEMINI_APPROVAL_MODE[send.mode]}`,
    // No image flag: the message says where each image is, and its folder joins the
    // workspace so Gemini's own file reader may open it.
    ...[...new Set(send.images.map((path) => dirname(path)))].map((dir) => `--include-directories=${dir}`),
    `--prompt=${send.text}`,
  ];
}

/** What reading Gemini's lines remembers between them. */
export interface GeminiLineState {
  /**
   * The assistant's text so far since the last tool or end. Gemini streams it in small
   * chunks (`delta: true`, gemini-cli 0.72.1), and each goes to the page as it comes;
   * the whole then takes their place.
   */
  text: string;
  /** How many runs of text came before this one: the growing words' key. */
  runs: number;
  /** The last `error` line of severity error: what a failure says when the result does not. */
  lastError: string;
}

export const newGeminiLineState = (): GeminiLineState => ({ text: '', runs: 0, lastError: '' });

/** The key the text now growing goes by. */
const geminiKey = (state: GeminiLineState): string => `gemini:${state.runs}`;

/** The text gathered so far, as one event in place of its chunks, and the gathering started again. */
export function flushGeminiText(state: GeminiLineState): RunnerEvent[] {
  const text = state.text;
  if (text === '') return [];
  const key = geminiKey(state);
  state.text = '';
  state.runs += 1;
  // Only spaces: the chunks the page has go, and nothing takes their place.
  return [{ kind: 'text', text: text.trim() === '' ? '' : text, replaces: [key] }];
}

/** What a person calls Gemini's built-in tools. Its to-do list is not a tool line. */
const GEMINI_TOOL_NAME: Readonly<Record<string, string | null>> = {
  run_shell_command: 'Shell',
  read_file: 'Read',
  read_many_files: 'Read',
  write_file: 'Write',
  replace: 'Edit',
  glob: 'Glob',
  grep_search: 'Grep',
  search_file_content: 'Grep',
  list_directory: 'List',
  web_fetch: 'WebFetch',
  google_web_search: 'WebSearch',
  write_todos: null,
};

const GEMINI_DETAIL_KEYS = ['command', 'file_path', 'absolute_path', 'path', 'dir_path', 'pattern', 'query', 'url', 'prompt'];

/**
 * One line of `gemini --output-format stream-json`, read: the assistant's text
 * (each chunk as it comes, then the whole at a tool or the end), each tool it uses, and the result. A
 * warning says nothing; an error is kept for the result.
 */
export function readGeminiLine(line: string, state: GeminiLineState): RunnerEvent[] {
  const parsed = parseObjectLine(line);
  if (parsed === null) return [];
  switch (parsed['type']) {
    case 'message': {
      const chunk = stringField(parsed, 'content');
      if (parsed['role'] !== 'assistant' || chunk === '') return [];
      state.text += chunk;
      return [{ kind: 'text-delta', key: geminiKey(state), text: chunk }];
    }
    case 'tool_use': {
      const toolName = stringField(parsed, 'tool_name');
      const known = GEMINI_TOOL_NAME[toolName];
      if (toolName === '' || known === null) return flushGeminiText(state);
      const name = known ?? toolName;
      const detail = detailFrom(name, parsed['parameters'], GEMINI_DETAIL_KEYS);
      return [...flushGeminiText(state), toolEvent(name, detail, parsed['parameters'], stringField(parsed, 'tool_id'))];
    }
    case 'tool_result':
      // What Harbor answered a save is read off its result.
      return savedEvent(stringField(parsed, 'tool_id'), parsed['status'] === 'success' ? parsed['output'] : '');
    case 'error': {
      const message = stringField(parsed, 'message').trim();
      if (parsed['severity'] === 'error' && message !== '') state.lastError = message;
      return [];
    }
    case 'result': {
      const text = flushGeminiText(state);
      if (parsed['status'] === 'success') return [...text, { kind: 'done', ok: true }];
      const error = isObject(parsed['error']) ? stringField(parsed['error'], 'message').trim() : '';
      return [...text, { kind: 'done', ok: false, error: error || state.lastError || 'Gemini CLI stopped: the run failed.' }];
    }
    default:
      return [];
  }
}

/**
 * Gemini CLI in a folder it was never told to trust exits 55 with "Gemini CLI is not
 * running in a trusted directory. To proceed, either use `--skip-trust`, set the
 * `GEMINI_CLI_TRUST_WORKSPACE=true` environment variable, or trust this directory in
 * interactive mode." (0.72.1). Harbor never skips that check for the person: it says how
 * to trust the folder in Gemini CLI itself.
 */
export function geminiRefusal(printed: string): string | null {
  if (!/--skip-trust|GEMINI_CLI_TRUST_WORKSPACE/.test(printed)) return null;
  return 'Gemini CLI does not trust this folder yet. Open the folder in Gemini CLI once (run `gemini` there and trust it), then send again.';
}

export const GEMINI_RUNNER: Runner = {
  binary: 'gemini',
  args: geminiArgs,
  takesPageId: true,
  keepsNoImages: true,
  refusal: geminiRefusal,
  reader: () => {
    const state = newGeminiLineState();
    return {
      read: (line) => readGeminiLine(line, state),
      lastError: () => state.lastError,
      // Text that came before an exit with no result still reaches the page.
      exited: () => flushGeminiText(state),
    };
  },
};
