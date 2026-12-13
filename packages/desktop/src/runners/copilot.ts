// GitHub Copilot CLI (`copilot`), run headless from the Threads page.
//
// `copilot --output-format json --resume=<id> | --session-id=<id> [--model <m>] <mode> --prompt=<text>`.
// A new chat takes the page's fresh UUID as its own (`--session-id`: "set the UUID
// for a new session"), as Claude Code does. Its JSONL lines are its session events
// (`assistant.message`, `tool.execution_start`, `session.error`, ...; the shapes are
// in @github/copilot-sdk's session-events.d.ts), and one last
// `{ "type": "result", "sessionId", "exitCode" }` line: exit code 1 when a
// session error (other than a model call warning) happened.
//
// Words as they are written: with streaming on (`--stream <mode>`, "Enable or disable
// streaming mode [possible values: on, off]", `copilot --help`; on unless the person's
// config turns it off) the JSONL carries `assistant.message_delta` lines,
// `data: { messageId, deltaContent }` (session-events.d.ts, 1.0.107; its JSON writer
// leaves out `assistant.streaming_delta` but not these). Each goes to the page as it
// comes, and the `assistant.message` with the same `messageId` takes their place.

import type { RunMode } from '../bridge.js';
import type { CheckedSend } from '../thread-runs.js';
import {
  detailFrom,
  effortArgs,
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
 * Copilot's permission flags for each mode. Prompt mode cannot ask, so it denies
 * whatever no rule allows: ask denies its shell and file writes outright (even
 * when the person's saved rules allow them), edits allows file writes (the shell
 * still only by the person's rules), and full allows every tool, path and URL.
 */
const COPILOT_MODE_ARGS: Readonly<Record<RunMode, readonly string[]>> = {
  ask: ['--deny-tool=shell', '--deny-tool=write'],
  edits: ['--allow-tool=write'],
  full: ['--allow-all'],
  plan: ['--deny-tool=shell', '--deny-tool=write'],
};

/**
 * The words after `copilot`. The message is the value of `--prompt=`, joined to it,
 * so a message that starts with `-` is never read as a flag.
 */
export function copilotArgs(send: CheckedSend): string[] {
  return [
    '--output-format',
    'json',
    // The words as they are written, whatever the person's config says.
    '--stream=on',
    send.newChat ? `--session-id=${send.id}` : `--resume=${send.id}`,
    ...modelArgs('--model', send.model),
    ...COPILOT_MODE_ARGS[send.mode],
    ...effortArgs('copilot', send.effort),
    // "Attach a file (image or native document) to the initial prompt" (`copilot --help`).
    ...send.images.map((path) => `--attachment=${path}`),
    `--prompt=${send.text}`,
  ];
}

/** What reading Copilot's lines remembers between them. */
export interface CopilotLineState {
  /** The last `session.error` message: what a failed result says. */
  lastError: string;
  /** Messages whose words are growing on the page (`assistant.message_delta`), by `messageId`. */
  growing: Set<string>;
}

export const newCopilotLineState = (): CopilotLineState => ({ lastError: '', growing: new Set() });

/** The key a message's growing words go by. */
const copilotKey = (messageId: string): string => `copilot:${messageId}`;

/** A sub-agent's event (`parentToolCallId` in its data, or an `agentId`), not the reply. */
const fromSubAgent = (parsed: Record<string, unknown>, data: Record<string, unknown>): boolean =>
  stringField(data, 'parentToolCallId') !== '' || stringField(parsed, 'agentId') !== '';

/** What a person calls Copilot's built-in tools. `report_intent` is its status line, not a tool line. */
const COPILOT_TOOL_NAME: Readonly<Record<string, string | null>> = {
  bash: 'Shell',
  view: 'Read',
  edit: 'Edit',
  create: 'Write',
  str_replace_editor: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  web_fetch: 'WebFetch',
  report_intent: null,
};

const COPILOT_DETAIL_KEYS = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'description'];

/** The tool line for one `tool.execution_start`, or null for none. */
function copilotTool(data: Record<string, unknown>): { name: string; detail: string } | null {
  const toolName = stringField(data, 'toolName');
  if (toolName === '') return null;
  const server = stringField(data, 'mcpServerName');
  if (server !== '') {
    const tool = stringField(data, 'mcpToolName') || toolName;
    const detail = detailFrom(tool, data['arguments'], COPILOT_DETAIL_KEYS);
    return { name: tool, detail: detail === tool ? oneLine(`${server} ${tool}`) : detail };
  }
  const known = COPILOT_TOOL_NAME[toolName];
  if (known === null) return null;
  const name = known ?? toolName;
  return { name, detail: detailFrom(name, data['arguments'], COPILOT_DETAIL_KEYS) };
}

/**
 * One line of `copilot --output-format json`, read: the assistant's messages (not a
 * sub-agent's), each tool as it starts, and the result. A `session.error` is kept,
 * not ended on: the result's exit code says whether the run failed.
 */
export function readCopilotLine(line: string, state: CopilotLineState): RunnerEvent[] {
  const parsed = parseObjectLine(line);
  if (parsed === null) return [];
  const data = isObject(parsed['data']) ? parsed['data'] : {};
  switch (parsed['type']) {
    case 'assistant.message_delta': {
      const messageId = stringField(data, 'messageId');
      const chunk = stringField(data, 'deltaContent');
      if (messageId === '' || chunk === '' || fromSubAgent(parsed, data)) return [];
      state.growing.add(messageId);
      return [{ kind: 'text-delta', key: copilotKey(messageId), text: chunk }];
    }
    case 'assistant.message': {
      if (fromSubAgent(parsed, data)) return [];
      const text = stringField(data, 'content');
      const messageId = stringField(data, 'messageId');
      // The whole message takes the place of its growing words, or takes them away when it has none.
      if (messageId !== '' && state.growing.delete(messageId)) {
        return [{ kind: 'text', text: text.trim() === '' ? '' : text, replaces: [copilotKey(messageId)] }];
      }
      return text.trim() === '' ? [] : [{ kind: 'text', text }];
    }
    case 'tool.execution_start': {
      const tool = copilotTool(data);
      return tool === null ? [] : [toolEvent(tool.name, tool.detail, data['arguments'], stringField(data, 'toolCallId'))];
    }
    case 'tool.execution_complete':
      // What Harbor answered a save is read off the call's result.
      return savedEvent(stringField(data, 'toolCallId'), data['success'] === false ? '' : data['result']);
    case 'session.error': {
      const message = stringField(data, 'message').trim();
      if (message !== '') state.lastError = message;
      return [];
    }
    case 'result':
      if (parsed['exitCode'] === 0) return [{ kind: 'done', ok: true }];
      return [{ kind: 'done', ok: false, error: state.lastError || 'GitHub Copilot stopped: the run failed.' }];
    default:
      return [];
  }
}

export const COPILOT_RUNNER: Runner = {
  binary: 'copilot',
  args: copilotArgs,
  takesPageId: true,
  seesImages: true,
  // Its `--plan` is checked in the interactive app only: plan mode runs as `ask` does,
  // with a line asking for a plan.
  plansByNote: true,
  reader: () => {
    const state = newCopilotLineState();
    return { read: (line) => readCopilotLine(line, state), lastError: () => state.lastError };
  },
};
