// Writing to an agent chat from the Threads page.
//
// The box under a thread sends the typed words to the agent that owns the chat,
// continuing that same session (or starting a new one), and streams the reply back
// as it comes. One run per thread at a time.
//
// Claude Code: `claude -p --resume <id> --output-format stream-json --verbose
// --include-partial-messages --input-format stream-json`, or `--session-id <id>` for a new chat, with
// `--permission-mode` from the page's mode. The message goes on stdin as one stream-json
// user line, and stdin stays open while the agent answers, so "Send now" can write more
// words to the running turn (`ThreadRuns.steer`). Claude Code's own docs ("Send messages
// to a running agent", code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode): "A
// message you send during tool calls reaches Claude after those tool calls finish. Claude
// then answers it and your earlier message in one response. If the turn ends first,
// Claude starts a new turn for it." Each line carries a uuid; a `result` line lists the
// ones its turn took in (`user_message_uuids`), so stdin is closed, and the run ends,
// only at a result that leaves none of Harbor's lines waiting. The words of every line
// go through Claude Code's own prompt path, so its UserPromptSubmit hooks (Harbor's
// recall and capture) see them as they see a typed prompt: the 2.1.337 schema speaks of a
// queued message "that a UserPromptSubmit hook then blocks". Every other agent reads its
// message once, from its arguments, so "Send now" there stops the answer and sends anew.
// Codex: `codex exec resume --json <id>`, or `codex exec --json -C <cwd>` for a new
// chat, with its sandbox from the page's mode. Cursor, Copilot, Gemini CLI and
// OpenCode: one file each under runners/. Nothing here touches the agent's own
// files; the agent does, as it would in a terminal.
//
// Approvals: in `ask` and `edits` a Claude Code run also gets `--mcp-config <file>
// --permission-prompt-tool mcp__harbor_approvals__approve`, so a call that needs the
// person's OK shows as a card in the chat (approvals.ts) instead of being refused.
//
// Plan mode: Claude Code `--permission-mode plan`, Cursor `--mode plan`, Gemini CLI
// `--approval-mode=plan` and OpenCode `--agent plan` are the agents' own. Codex and
// Copilot have no headless plan mode Harbor has checked, so they run read-only
// (Codex's read-only sandbox, Copilot's shell and write tools denied) with a line
// after the message asking for a plan (`withPlanNote`). No approvals in plan mode:
// nothing it may do needs a yes.
//
// Effort (`effortArgs`): Claude Code `--effort <level>`, Codex
// `-c model_reasoning_effort="<level>"`, Copilot `--reasoning-effort=<level>`. The
// other three CLIs take no level, so none is passed.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, appendFileSync, constants as fsConstants, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

import { type AgentPlans, claudeBillingOf } from './agent-plan.js';
import { type AgentAccounts, DEFAULT_ACCOUNT, isAccountId } from './agent-accounts.js';
import { fakeLimitEnd, limitEndOf } from './limit-end.js';
import { type ApprovalServer, ChatGrants, type OpenGate } from './approvals.js';
import type {
  AgentPlanUsage,
  ApprovalAuto,
  HarborSave,
  HarborSaveResult,
  RunEffort,
  RunMode,
  ThreadRunEvent,
  RunningThread,
  ThreadRunning,
  ThreadSendReply,
  ThreadSteerReply,
  UsageTokens,
} from './bridge.js';
import { claudeSendFolder } from './claude-chat-folder.js';
import { isThreadId } from './harbor-cli.js';
import { guardStopFiles, harborDir, heldRule, liftedGrant } from './held-rule.js';
import type { RunUsage } from './run-usage.js';
import { RUNNERS } from './runners/index.js';
import { effortArgs, harborSaveOf, savedEvent } from './runners/shared.js';
import { imageTypeOfPath, MAX_IMAGES } from './thread-attachments.js';

/** The longest message the box may send, in characters. */
export const MAX_SEND_TEXT = 20_000;
/**
 * After an answer ended with Claude Code's own agent still working and that agent is
 * done, how long the run waits for the turn Claude Code takes with what it found.
 */
const SETTLE_MS = 30_000;

/** A run that prints nothing for this long is stopped; one still printing works on however long it takes. */
export const RUN_TIMEOUT_MS = 30 * 60_000;
/** How long a stopped agent gets to exit on SIGTERM before SIGKILL. */
export const KILL_GRACE_MS = 3_000;
/**
 * How long an agent whose answer ended on its own gets to exit before the next message
 * kills it: Claude Code runs its SessionEnd hooks first (Harbor's report has 5 s of them).
 */
export const EXIT_GRACE_MS = 15_000;
/** The most a tool line says. */
export const MAX_TOOL_DETAIL = 200;
/** The most of the agent's stderr a failure shows. */
const STDERR_TAIL = 300;
/** How often, at most, a run says it is still printing (`alive`), in ms. */
export const ALIVE_EVERY_MS = 15_000;

/** What a person calls each agent, by the vendor id a thread carries. */
const AGENT_NAME: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

/** The modes the page may ask for. */
const RUN_MODES: readonly RunMode[] = ['ask', 'edits', 'full', 'plan'];

/** The effort levels the page may ask for. */
export const RUN_EFFORTS: readonly RunEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The levels each agent's CLI takes (the page offers the same, composer-options.ts).
 * Claude Code (`claude --help`) and Codex (every model `codex debug models` lists)
 * take all five. Copilot's levels "depend on the model" and it lists none per model,
 * so it gets the three every model takes.
 */
export function effortsFor(vendor: string): readonly RunEffort[] {
  if (vendor === 'claude' || vendor === 'codex') return RUN_EFFORTS;
  if (vendor === 'copilot') return ['low', 'medium', 'high'];
  return [];
}

/** A fresh UUID v4, as the page makes for a new chat (and as `claude --session-id` needs). */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The agent's name in a sentence: its own name when Harbor knows it, else the id as given. */
export function agentName(vendor: string): string {
  return AGENT_NAME[vendor] ?? (vendor.trim() === '' ? 'this agent' : vendor);
}

/** Why a run could not start: the agent is not on the PATH. */
export const agentMissing = (vendor: string): string =>
  `${agentName(vendor)} is not installed on this Mac, or not on the PATH Harbor runs with.`;
/** Why a second send in the same thread is turned away. */
export const stillAnswering = (vendor: string): string => `${agentName(vendor)} is still answering in this chat.`;
const noReply = (vendor: string): string => `${agentName(vendor)} stopped without a reply.`;
const timedOut = (vendor: string): string =>
  `${agentName(vendor)} printed nothing for 30 minutes, so Harbor stopped it. Send again to carry on.`;

export const CLAUDE_MISSING = agentMissing('claude');
export const CODEX_MISSING = agentMissing('codex');
export const STILL_ANSWERING = stillAnswering('claude');
export const STOPPED = 'Stopped.';
const NO_REPLY = noReply('claude');

/** A send the page asked for, checked: every field there and of the right shape. */
export interface CheckedSend {
  id: string;
  vendor: string;
  cwd: string;
  text: string;
  mode: RunMode;
  newChat: boolean;
  /** The model to run on, or null for the agent's own default. */
  model: string | null;
  /** Images for the agent: absolute paths inside Harbor's image folder, at most 5. */
  images: string[];
  /** How hard the agent thinks; absent or null for the agent's own default. */
  effort?: RunEffort | null;
  /** A second opinion: run in `ask`, nothing asked in the chat, and Claude Code denied the tools that write (`LOOK_ONLY_DENIED`). */
  lookOnly?: boolean;
  /**
   * The person said "Don't carry this" on a new chat's "Where you left off" card: the agent
   * runs with `HARBOR_LEFT_OFF=0`, so Harbor's prompt hook leaves the brief out.
   */
  noLeftOff?: boolean;
  /** Chats the new chat's card left out (the one open beside it), so the agent gets what the card showed. */
  leftOffExclude?: string[];
  /**
   * A copy of this Claude Code chat: the new chat `id` starts with its whole history
   * (`--resume <forkOf> --fork-session`). For a chat running in another window, which
   * Claude Code will not let a second process add to.
   */
  forkOf?: string;
}

/** The switch Harbor's prompt hook reads (`LEFT_OFF_ENV` in the CLI's `hooks/_left-off.mjs`). */
export const LEFT_OFF_ENV = 'HARBOR_LEFT_OFF';
/** The chats it leaves out, by session ids, comma separated (`LEFT_OFF_EXCLUDE_ENV` there). */
export const LEFT_OFF_EXCLUDE_ENV = 'HARBOR_LEFT_OFF_EXCLUDE';

/** The agent's environment for a checked send: the left-off switch and its exclusions. */
export function leftOffEnv(env: NodeJS.ProcessEnv, checked: CheckedSend): NodeJS.ProcessEnv {
  if (checked.noLeftOff === true) return { ...env, [LEFT_OFF_ENV]: '0' };
  if (checked.leftOffExclude && checked.leftOffExclude.length > 0) {
    return { ...env, [LEFT_OFF_EXCLUDE_ENV]: checked.leftOffExclude.join(',') };
  }
  return env;
}

/** The switch Harbor's prompt hook reads (`ONE_TURN_ENV` in the CLI's `hooks/session-context.mjs`). */
export const ONE_TURN_ENV = 'HARBOR_ONE_TURN';

/**
 * The agent's environment, with `ONE_TURN_ENV` set for an agent whose commands end with
 * its answer, so the prompt hook tells it to start a server that must stay up detached.
 */
export function oneTurnEnv(env: NodeJS.ProcessEnv, endsCommandsWithTurn: boolean): NodeJS.ProcessEnv {
  return endsCommandsWithTurn ? { ...env, [ONE_TURN_ENV]: '1' } : env;
}

/**
 * The tools a look-only Claude Code run is denied (`--disallowedTools`), so a rule in
 * the person's own settings that allows one cannot let a second opinion change a file.
 * Bash too: Claude Code has no sandbox, and an allowed command could write. It still
 * reads with Read, Grep and Glob. Every other agent's `ask` mode is read-only already
 * (its sandbox or its own mode).
 */
export const LOOK_ONLY_DENIED: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'];

/** The line a plan-mode message ends with, for an agent with no plan mode of its own. */
export const PLAN_NOTE =
  'Plan only: read what you need, change nothing, and end with a short numbered plan for me to approve.';

/** The message with the plan line after it, in plan mode; any other mode as it is. */
export function withPlanNote(send: CheckedSend): CheckedSend {
  return send.mode === 'plan' ? { ...send, text: `${send.text}\n\n${PLAN_NOTE}` } : send;
}

/** What a send needs to know about the images Harbor kept: whether a path is one of them. */
export interface ImageOwner {
  owns(path: unknown): path is string;
}

/** The words a message with images and no words of its own carries. */
export const imagesOnlyText = (count: number): string =>
  count === 1 ? 'Look at the attached image.' : `Look at the ${count} attached images.`;

/**
 * The message for an agent that cannot take an image file as such: the words, then
 * one line per image saying where it is, so the agent can open it.
 */
export function withImagePaths(send: CheckedSend): CheckedSend {
  if (send.images.length === 0) return send;
  const lines = send.images.map((path) => `Image attached at ${path}`);
  return { ...send, text: `${send.text}\n\n${lines.join('\n')}` };
}

/**
 * A model name Harbor passes on as one word after the agent's model flag: letters,
 * digits and `. _ : / [ ] -`, 1 to 100 of them, and never a leading `-` (that would
 * read as a flag).
 */
const MODEL_NAME = /^[A-Za-z0-9._:/[\]][A-Za-z0-9._:/[\]-]{0,99}$/;

/** Whether `value` is a model name Harbor may pass to an agent (see `MODEL_NAME`). */
export const isModelName = (value: unknown): value is string => typeof value === 'string' && MODEL_NAME.test(value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The added account a send names, or undefined for the default one (or none named). */
export function runAccountOf(request: unknown): string | undefined {
  if (!isObject(request)) return undefined;
  const account = request['account'];
  return isAccountId(account) && account !== DEFAULT_ACCOUNT ? account : undefined;
}

const isRunMode = (value: unknown): value is RunMode => typeof value === 'string' && (RUN_MODES as readonly string[]).includes(value);

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The request as the page sent it, or why it cannot be sent, in a plain sentence. */
export function checkSendRequest(request: unknown, imageOwner?: ImageOwner): CheckedSend | { error: string } {
  if (!isObject(request)) return { error: 'Harbor could not send this: the message was not given.' };
  const { id, vendor, cwd, mode, newChat, model, images: rawImages, effort } = request;
  let { text } = request;
  if (!isThreadId(id)) return { error: 'Harbor could not send this: that is not a thread id.' };
  if (typeof newChat !== 'boolean') return { error: 'Harbor could not send this: the page did not say whether this is a new chat.' };
  if (newChat && !UUID_V4.test(id)) return { error: 'Harbor could not send this: a new chat needs a fresh id.' };
  if (typeof vendor !== 'string' || vendor === '') return { error: 'Harbor could not send this: the chat does not say which agent it is.' };
  if (!isRunMode(mode)) return { error: 'Harbor could not send this: choose what the agent may do (ask, edits or full).' };
  // No model (or one from a page older than the picker) runs on the agent's own default.
  if (model !== undefined && model !== null && !isModelName(model)) {
    return { error: 'Harbor could not send this: that model name is not one Harbor can pass on.' };
  }
  if (effort !== undefined && effort !== null && !(RUN_EFFORTS as readonly unknown[]).includes(effort)) {
    return { error: 'Harbor could not send this: choose how hard the agent thinks (low, medium, high, extra high or max).' };
  }
  const levels: readonly string[] = effortsFor(vendor);
  if (typeof effort === 'string' && levels.length > 0 && !levels.includes(effort)) {
    return { error: `Harbor could not send this: ${agentName(vendor)} does not take that effort level. Choose low, medium or high.` };
  }
  // Images are paths Harbor wrote itself, never any file the page names.
  const images: string[] = [];
  if (rawImages !== undefined && rawImages !== null) {
    if (!Array.isArray(rawImages)) return { error: 'Harbor could not send this: the images were not a list.' };
    if (rawImages.length > MAX_IMAGES) return { error: `A message can carry ${MAX_IMAGES} images at most.` };
    for (const path of rawImages) {
      if (imageOwner === undefined || !imageOwner.owns(path)) {
        return { error: 'Harbor could not send this: an image is not one Harbor kept for this message. Attach it again.' };
      }
      images.push(path);
    }
  }
  if (images.length > 0 && typeof text === 'string' && text.trim() === '') text = imagesOnlyText(images.length);
  if (typeof text !== 'string' || text.trim() === '') return { error: 'Write a message first.' };
  if (text.length > MAX_SEND_TEXT) {
    return { error: `This message is too long to send: keep it under ${MAX_SEND_TEXT.toLocaleString('en-US')} characters.` };
  }
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd) || !isDirectory(cwd)) {
    return { error: 'Harbor could not send this: the folder this chat ran in is not on this computer any more.' };
  }
  // A second opinion reads only, whatever mode the page sent.
  const lookOnly = request['lookOnly'] === true;
  // Only a new chat is briefed, so only a new chat can be told not to be.
  const noLeftOff = newChat && request['leftOff'] === false;
  // A copy is a new Claude Code chat made from one that exists, never the same id.
  const forkOf = request['forkOf'];
  if (forkOf !== undefined && forkOf !== null) {
    if (!newChat || vendor !== 'claude' || !isThreadId(forkOf) || forkOf === id) {
      return { error: 'Harbor could not send this: only a new Claude Code chat can start as a copy of another.' };
    }
  }
  const rawExclude = request['leftOffExclude'];
  const leftOffExclude =
    newChat && !noLeftOff && Array.isArray(rawExclude) ? rawExclude.filter((each): each is string => isThreadId(each)).slice(0, 20) : [];
  return {
    id,
    vendor,
    cwd,
    text,
    mode: lookOnly ? 'ask' : mode,
    newChat,
    model: isModelName(model) ? model : null,
    images,
    ...(typeof effort === 'string' ? { effort: effort as RunEffort } : {}),
    ...(lookOnly ? { lookOnly: true } : {}),
    ...(noLeftOff ? { noLeftOff: true } : {}),
    ...(leftOffExclude.length > 0 ? { leftOffExclude } : {}),
    ...(typeof forkOf === 'string' ? { forkOf } : {}),
  };
}

/**
 * An agent's binary on the PATH the app runs with, from absolute PATH folders only:
 * a relative one (such as `.`) would run a binary planted in the chat's repo.
 */
export function binaryOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const names = platform === 'win32' ? [`${name}.exe`] : [name];
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue;
    for (const file of names.map((each) => join(dir, each))) {
      try {
        accessSync(file, fsConstants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** `claude` on the PATH the app runs with (see `binaryOnPath`). */
export function claudeOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  return binaryOnPath('claude', env, platform);
}

/** `codex` on the PATH the app runs with (see `binaryOnPath`). */
export function codexOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  return binaryOnPath('codex', env, platform);
}

/** One short line: spaces folded, at most `MAX_TOOL_DETAIL` characters. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= MAX_TOOL_DETAIL ? line : `${line.slice(0, MAX_TOOL_DETAIL - 3)}...`;
}

/** One line for a tool use: its command, file, pattern or address, on one line and short. */
export function toolDetail(name: string, input: unknown): string {
  const fields = isObject(input) ? input : {};
  const found = ['command', 'file_path', 'pattern', 'url']
    .map((key) => fields[key])
    .find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return oneLine(found ?? name);
}

/** Claude Code's `--permission-mode` for each mode (`default` asks, so in `-p` it only reads). */
const CLAUDE_PERMISSION_MODE: Readonly<Record<RunMode, string>> = {
  ask: 'default',
  edits: 'acceptEdits',
  full: 'bypassPermissions',
  plan: 'plan',
};

/** The words after `claude`. No shell, and the words after `--`, so a message that starts with `-` is never read as a flag. */
export function claudeArgs(send: CheckedSend): string[] {
  return [
    '-p',
    // A copy: the chat's whole history under the new id ("When resuming, create a new
    // session ID instead of reusing the original", `claude --help`, 2.1.337).
    ...(send.forkOf !== undefined
      ? ['--resume', send.forkOf, '--fork-session', '--session-id', send.id]
      : [send.newChat ? '--session-id' : '--resume', send.id]),
    '--permission-mode',
    CLAUDE_PERMISSION_MODE[send.mode],
    '--output-format',
    'stream-json',
    '--verbose',
    // "Include partial message chunks as they arrive (only works with --print and
    // --output-format=stream-json)" (`claude --help`, 2.1.337): the reply streams word by word.
    '--include-partial-messages',
    // "Comma or space-separated list of tool names to deny" (`claude --help`): one word, so nothing after it is read as a tool.
    ...(send.lookOnly === true ? ['--disallowedTools', LOOK_ONLY_DENIED.join(',')] : []),
    // "Turn on Claude in Chrome" (`claude --help`): `-p` leaves it off, so without this
    // a chat run from Harbor cannot reach the person's Chrome the way their terminal can.
    // Look only stays without it: Chrome clicks and types on live sites.
    ...(send.lookOnly === true ? [] : ['--chrome']),
    ...(send.model === null ? [] : ['--model', send.model]),
    ...effortArgs('claude', send.effort),
    // The message goes on stdin as a stream-json user line (`claudeStdin`), and more may follow.
    '--input-format',
    'stream-json',
  ];
}

/**
 * One stream-json user line for Claude Code's stdin: the words (and images, each a
 * base64 block before them), the chat's id, and `uuid`, which the turn that takes the
 * line in lists back in its `result` line's `user_message_uuids`.
 */
export function claudeUserLine(content: string | readonly Record<string, unknown>[], sessionId: string, uuid?: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: sessionId,
    ...(uuid === undefined ? {} : { uuid }),
  })}\n`;
}

/**
 * What Claude Code reads on stdin for the message that starts a run (`--input-format
 * stream-json`): one user line, each image as a base64 block, then the words.
 */
export function claudeStdin(send: CheckedSend, uuid?: string): string {
  if (send.images.length === 0) return claudeUserLine(send.text, send.id, uuid);
  const content = [
    ...send.images.map((path) => ({
      type: 'image',
      source: { type: 'base64', media_type: imageTypeOfPath(path) ?? 'image/png', data: readFileSync(path).toString('base64') },
    })),
    { type: 'text', text: send.text },
  ];
  return claudeUserLine(content, send.id, uuid);
}

/**
 * Codex's sandbox for each mode. `-c` because `codex exec resume` has no `-s`; the
 * network is turned off for edits even when the person's config turned it on.
 */
const CODEX_MODE_ARGS: Readonly<Record<RunMode, readonly string[]>> = {
  ask: ['-c', 'sandbox_mode="read-only"'],
  edits: ['-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=false'],
  full: ['--dangerously-bypass-approvals-and-sandbox'],
  // No headless plan mode: read-only, and the message asks for a plan (`withPlanNote`).
  plan: ['-c', 'sandbox_mode="read-only"'],
};

/**
 * The words after `codex`: a new chat in the folder, or the chat `id` resumed. The model
 * (`-m`, which `codex exec` and `codex exec resume` both take) goes before the id, and
 * the message comes last, after `--`.
 */
export function codexArgs(send: CheckedSend): string[] {
  const mode = CODEX_MODE_ARGS[send.mode];
  const model = [...(send.model === null ? [] : ['-m', send.model]), ...effortArgs('codex', send.effort)];
  // `--image=<file>` joined, so a path is never read as the session id or the message.
  const images = send.images.map((path) => `--image=${path}`);
  if (send.newChat) return ['exec', '--json', '-C', send.cwd, ...mode, ...model, ...images, '--', send.text];
  return ['exec', 'resume', '--json', ...mode, ...model, ...images, send.id, '--', send.text];
}

/** What one output line says the page should see, in order. */
type LineEvent =
  | { kind: 'session'; sessionId: string }
  /** Finished words; `replaces` names the growing words they are the whole of (see `ThreadRunEvent`). */
  | { kind: 'text'; text: string; replaces?: string[] }
  /** Words as the agent writes them, added to the growing words named `key`. */
  | { kind: 'text-delta'; key: string; text: string }
  /** A tool the agent used; `saved` when it is Harbor's save tool (`harborSaveOf`). */
  | { kind: 'tool'; name: string; detail: string; saved?: HarborSave }
  /** What Harbor answered the call named `call`; passed on only when that call was a save. */
  | ({ kind: 'harbor-saved'; call: string } & HarborSaveResult)
  | { kind: 'plan'; text: string }
  /**
   * A turn's end. For Claude Code, `consumed` is the user lines' uuids the turn took in
   * (`user_message_uuids`) and `queued` how many sends still wait (`queued_turn_count`),
   * each only when the line carries it: a run with input still waiting goes on.
   */
  | { kind: 'done'; ok: boolean; error?: string; consumed?: string[]; queued?: number }
  /**
   * Claude Code started (`open`) or ended one of its own agents (`task_started`,
   * `task_notification`). An answer that ends while one still works goes on: when it
   * is done Claude Code takes another turn. Not shown in the chat.
   */
  | { kind: 'task'; id: string; open: boolean }
  /**
   * Claude Code compacting the chat (its `status: "compacting"` line): a turn has begun
   * that prints nothing until the summary is written, often longer than the wait for a
   * next turn. Not shown in the chat.
   */
  | { kind: 'compacting' }
  /** Claude Code's init line: where its credential came from (`apiKeySource`). Not shown in the chat. */
  | { kind: 'account'; apiKeySource: unknown }
  /** Claude Code's `rate_limit_event`: its `rate_limit_info`, for the plan's limits. Not shown in the chat. */
  | { kind: 'rate-limit'; info: unknown }
  /** The tokens a turn used, for an agent whose chat files keep no count (Cursor). Kept, not shown in the chat. */
  | { kind: 'usage'; tokens: UsageTokens; model: string | null };

/** What a Claude Code `result` line says about the input it took in and what still waits. */
function resultInput(parsed: Record<string, unknown>): { consumed?: string[]; queued?: number } {
  const uuids = parsed['user_message_uuids'];
  const queued = parsed['queued_turn_count'];
  return {
    ...(Array.isArray(uuids) ? { consumed: uuids.filter((uuid): uuid is string => typeof uuid === 'string') } : {}),
    ...(typeof queued === 'number' && Number.isFinite(queued) ? { queued } : {}),
  };
}

/**
 * One line of `claude --output-format stream-json --verbose`, read. In plan mode
 * Claude Code hands its plan over with its ExitPlanMode tool: that comes out as
 * the plan, not as a tool line.
 *
 * Besides the plan: the assistant's text and tool calls, the end of each turn, and,
 * for the plan's limits only, the init line's `apiKeySource` and each
 * `rate_limit_event` (agent-plan.ts). Anything else (tool results, a line that is
 * not JSON) says nothing.
 */
/**
 * Claude Code's task types that are agents of its own: when one ends, Claude Code takes
 * another turn with what it found. A background shell (`local_bash`, a dev server) is
 * not one: it may never end, and no turn waits on it.
 */
const AGENT_TASKS: ReadonlySet<string> = new Set(['local_agent', 'remote_agent', 'local_workflow', 'in_process_teammate']);

export function readStreamLine(line: string): LineEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(parsed)) return [];
  if (parsed['type'] === 'assistant') {
    const message = parsed['message'];
    const content = isObject(message) ? message['content'] : undefined;
    if (!Array.isArray(content)) return [];
    const events: LineEvent[] = [];
    for (const block of content) {
      if (!isObject(block)) continue;
      if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
        events.push({ kind: 'text', text: block['text'] });
      } else if (block['type'] === 'tool_use' && block['name'] === 'ExitPlanMode') {
        const input = block['input'];
        const plan = isObject(input) && typeof input['plan'] === 'string' ? input['plan'].trim() : '';
        if (plan !== '') events.push({ kind: 'plan', text: plan });
      } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
        const saved = harborSaveOf(block['name'], block['input'], typeof block['id'] === 'string' ? block['id'] : '');
        events.push({ kind: 'tool', name: block['name'], detail: toolDetail(block['name'], block['input']), ...(saved === null ? {} : { saved }) });
      }
    }
    return events;
  }
  // A tool's result comes back as a user line; what Harbor answered a save is read off it.
  if (parsed['type'] === 'user') {
    const message = parsed['message'];
    const content = isObject(message) ? message['content'] : undefined;
    if (!Array.isArray(content)) return [];
    return content
      .filter(isObject)
      .filter((block) => block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string')
      .flatMap((block) => savedEvent(String(block['tool_use_id']), block['content']));
  }
  if (parsed['type'] === 'result') {
    const input = resultInput(parsed);
    if (parsed['is_error'] !== true) return [{ kind: 'done', ok: true, ...input }];
    const result = typeof parsed['result'] === 'string' ? parsed['result'].trim() : '';
    const subtype = typeof parsed['subtype'] === 'string' ? parsed['subtype'] : '';
    const error = result !== '' ? result : subtype !== '' ? `Claude Code stopped: ${subtype}.` : NO_REPLY;
    return [{ kind: 'done', ok: false, error, ...input }];
  }
  if (parsed['type'] === 'system' && typeof parsed['task_id'] === 'string' && parsed['task_id'] !== '') {
    if (parsed['subtype'] === 'task_started' && typeof parsed['task_type'] === 'string' && AGENT_TASKS.has(parsed['task_type'])) {
      return [{ kind: 'task', id: parsed['task_id'], open: true }];
    }
    if (parsed['subtype'] === 'task_notification') return [{ kind: 'task', id: parsed['task_id'], open: false }];
    return [];
  }
  if (parsed['type'] === 'system' && parsed['subtype'] === 'status' && parsed['status'] === 'compacting') {
    return [{ kind: 'compacting' }];
  }
  if (parsed['type'] === 'system' && parsed['subtype'] === 'init' && 'apiKeySource' in parsed) {
    return [{ kind: 'account', apiKeySource: parsed['apiKeySource'] }];
  }
  if (parsed['type'] === 'rate_limit_event' && isObject(parsed['rate_limit_info'])) {
    return [{ kind: 'rate-limit', info: parsed['rate_limit_info'] }];
  }
  return [];
}

/** The words of a `result` line that ended well, or '' for any other line. */
function successResult(line: string): string {
  if (!line.includes('"result"')) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return '';
  }
  if (!isObject(parsed) || parsed['type'] !== 'result' || parsed['is_error'] === true) return '';
  return typeof parsed['result'] === 'string' ? parsed['result'].trim() : '';
}

/** One text block of a Claude Code reply still growing on the page. */
interface GrowingBlock {
  key: string;
  messageId: string;
  index: number;
  /** Its `content_block_stop` came: the words are all there. */
  stopped: boolean;
}

/**
 * Claude Code's words as it writes them (`--include-partial-messages`), and the whole
 * message taking their place when it comes.
 *
 * With the flag, besides its usual lines, Claude Code prints each API stream event as
 * `{"type":"stream_event","event":{...},"session_id","parent_tool_use_id":null,"uuid",
 * "api_message_id"?,"abandoned_blocks"?}` (the print-mode writer in the 2.1.337 binary).
 * `message_start` names the message (`event.message.id`); a text block's
 * `content_block_start` and each `content_block_delta` `text_delta` go to the page as
 * growing words, keyed `<message id>:<block index>`; tool input, thinking and pings say
 * nothing here (a tool shows when its whole `assistant` line comes, as before).
 *
 * The `assistant` line with the same `message.id` then carries the whole words: they
 * replace the growing blocks of that message that stopped (Claude Code may join text
 * blocks that follow one another into one line, so one line can stand for several), or
 * one each when the line has as many text blocks as are growing. A stream cut off and
 * retried says `abandoned_blocks` (`{api_message_id, from_block_index}`): those blocks'
 * words go. A sub-agent's events (`parent_tool_use_id` set) are not the reply.
 *
 * Nothing here is a turn's end, the plan's limits or its sign-in, so `result`,
 * `rate_limit_event` and `init` read as before, and so does live steering.
 */
export function claudePartials(): (line: string, events: LineEvent[]) => LineEvent[] {
  let blocks: GrowingBlock[] = [];
  let messageId = '';
  let messages = 0;

  const streamEvent = (parsed: Record<string, unknown>): LineEvent[] => {
    const parent = parsed['parent_tool_use_id'];
    if (parent !== null && parent !== undefined) return [];
    const event = parsed['event'];
    if (!isObject(event)) return [];
    const apiId = typeof parsed['api_message_id'] === 'string' ? parsed['api_message_id'] : '';
    const out: LineEvent[] = [];
    if (event['type'] === 'message_start') {
      const message = event['message'];
      const id = isObject(message) && typeof message['id'] === 'string' ? message['id'] : '';
      messages += 1;
      messageId = id || apiId || `message-${messages}`;
    }
    const id = apiId || messageId;
    const index = typeof event['index'] === 'number' ? event['index'] : -1;
    const blockAt = (): GrowingBlock | undefined => blocks.find((block) => block.messageId === id && block.index === index);
    const grow = (text: string): void => {
      if (text === '' || id === '' || index < 0) return;
      let block = blockAt();
      if (block === undefined) {
        block = { key: `${id}:${index}`, messageId: id, index, stopped: false };
        blocks.push(block);
      }
      out.push({ kind: 'text-delta', key: block.key, text });
    };
    if (event['type'] === 'content_block_start') {
      const start = event['content_block'];
      if (isObject(start) && start['type'] === 'text') {
        if (id !== '' && index >= 0 && blockAt() === undefined) {
          blocks.push({ key: `${id}:${index}`, messageId: id, index, stopped: false });
        }
        if (typeof start['text'] === 'string') grow(start['text']);
      }
    } else if (event['type'] === 'content_block_delta') {
      const delta = event['delta'];
      if (isObject(delta) && delta['type'] === 'text_delta' && typeof delta['text'] === 'string') grow(delta['text']);
    } else if (event['type'] === 'content_block_stop') {
      const block = blockAt();
      if (block !== undefined) block.stopped = true;
    }
    const abandoned = parsed['abandoned_blocks'];
    if (isObject(abandoned) && typeof abandoned['from_block_index'] === 'number') {
      const from = abandoned['from_block_index'];
      const of = typeof abandoned['api_message_id'] === 'string' ? abandoned['api_message_id'] : id;
      const gone = blocks.filter((block) => block.messageId === of && block.index >= from);
      if (gone.length > 0) {
        blocks = blocks.filter((block) => !gone.includes(block));
        out.push({ kind: 'text', text: '', replaces: gone.map((block) => block.key) });
      }
    }
    return out;
  };

  return (line, events) => {
    const isStream = line.includes('"stream_event"');
    if (!isStream && (blocks.length === 0 || !events.some((event) => event.kind === 'text'))) return events;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return events;
    }
    if (!isObject(parsed)) return events;
    if (parsed['type'] === 'stream_event') return streamEvent(parsed);
    if (parsed['type'] !== 'assistant') return events;
    const message = parsed['message'];
    const id = isObject(message) && typeof message['id'] === 'string' ? message['id'] : messageId;
    const growing = blocks.filter((block) => block.messageId === id);
    if (growing.length === 0) return events;
    const stopped = growing.filter((block) => block.stopped);
    const candidates = stopped.length > 0 ? stopped : growing;
    const texts = events.filter((event) => event.kind === 'text').length;
    let nth = 0;
    return events.map((event) => {
      if (event.kind !== 'text') return event;
      const taken = texts === candidates.length ? candidates.slice(nth, nth + 1) : nth === 0 ? candidates : [];
      nth += 1;
      if (taken.length === 0) return event;
      blocks = blocks.filter((block) => !taken.includes(block));
      return { ...event, replaces: taken.map((block) => block.key) };
    });
  };
}

/**
 * Reads one Claude Code run's lines ({@link readStreamLine}), and keeps what the run
 * said back when it never spoke as the model: a command Claude Code runs itself in
 * print mode (`/compact`, `/context`) answers only in its `result` line ("Compacted",
 * "Not enough messages to compact."). A turn the model worked in (words, a tool, a
 * plan) already showed its own, so nothing is shown twice.
 */
export function claudeLineReader(): (line: string) => LineEvent[] {
  let spoke = false;
  const partials = claudePartials();
  return (line) => {
    const events = partials(line, readStreamLine(line));
    if (events.some((event) => event.kind === 'text' || event.kind === 'text-delta' || event.kind === 'tool' || event.kind === 'plan')) {
      spoke = true;
    }
    if (spoke || !events.some((event) => event.kind === 'done' && event.ok)) return events;
    const said = successResult(line);
    return said === '' ? events : [{ kind: 'text', text: said }, ...events];
  };
}

/** What reading Codex's lines remembers between them. */
export interface CodexLineState {
  /** Items whose tool line went out already (on `item.started`), so `item.completed` does not repeat it. */
  shown: Set<string>;
  /** The last `error` event's message: what a failure says when the turn does not. */
  lastError: string;
}

export const newCodexLineState = (): CodexLineState => ({ shown: new Set(), lastError: '' });

const stringField = (value: Record<string, unknown>, key: string): string =>
  typeof value[key] === 'string' ? value[key] : '';

/** The tool line for one Codex item, or null when the item is not a tool (a message, reasoning, a to-do list). */
function codexTool(item: Record<string, unknown>): { name: string; detail: string; saved?: HarborSave } | null {
  switch (item['type']) {
    case 'command_execution':
      return { name: 'Shell', detail: oneLine(stringField(item, 'command') || 'Shell') };
    case 'file_change': {
      const changes = Array.isArray(item['changes']) ? item['changes'] : [];
      const paths = changes.filter(isObject).map((change) => stringField(change, 'path')).filter((path) => path !== '');
      return { name: 'Edit', detail: oneLine(paths.length > 0 ? paths.join(', ') : 'Edit') };
    }
    case 'mcp_tool_call': {
      const tool = stringField(item, 'tool') || 'Tool';
      const server = stringField(item, 'server');
      const detail = toolDetail(tool, item['arguments']);
      const saved = harborSaveOf(tool, item['arguments'], stringField(item, 'id'));
      return {
        name: tool,
        detail: detail === tool && server !== '' ? oneLine(`${server} ${tool}`) : detail,
        ...(saved === null ? {} : { saved }),
      };
    }
    case 'web_search':
      return { name: 'WebSearch', detail: oneLine(stringField(item, 'query') || 'WebSearch') };
    default:
      return null;
  }
}

/**
 * One line of `codex exec --json`, read: the thread id, the agent's messages, its
 * commands, file changes and tool calls, and how the turn ended. An `error` event is
 * kept, not ended on: Codex may retry, and the turn's own end says what happened.
 */
export function readCodexLine(line: string, state: CodexLineState): LineEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(parsed)) return [];
  switch (parsed['type']) {
    case 'thread.started': {
      const sessionId = stringField(parsed, 'thread_id');
      return sessionId === '' ? [] : [{ kind: 'session', sessionId }];
    }
    case 'item.started':
    case 'item.completed': {
      const item = parsed['item'];
      if (!isObject(item)) return [];
      const id = stringField(item, 'id');
      if (item['type'] === 'agent_message') {
        const text = stringField(item, 'text');
        return parsed['type'] === 'item.completed' && text !== '' ? [{ kind: 'text', text }] : [];
      }
      // An MCP call's result comes with the item's end: what Harbor answered a save is read off it.
      const result =
        parsed['type'] === 'item.completed' && item['type'] === 'mcp_tool_call'
          ? savedEvent(id, item['status'] === 'failed' ? '' : item['result'])
          : [];
      const tool = codexTool(item);
      if (tool === null || (id !== '' && state.shown.has(id))) return result;
      if (id !== '') state.shown.add(id);
      return [{ kind: 'tool', ...tool }, ...result];
    }
    case 'turn.completed':
      return [{ kind: 'done', ok: true }];
    case 'turn.failed': {
      const error = parsed['error'];
      const message = isObject(error) ? stringField(error, 'message').trim() : '';
      return [{ kind: 'done', ok: false, error: message || state.lastError || 'Codex stopped: the turn failed.' }];
    }
    case 'error': {
      const message = stringField(parsed, 'message').trim();
      if (message !== '') state.lastError = message;
      return [];
    }
    default:
      return [];
  }
}

/**
 * Codex's refusals on stderr, said in plain words (codex-cli 0.177.4). Outside a git
 * repository or a folder trusted in Codex, `codex exec` exits 1 with "Not inside a
 * trusted directory and --skip-git-repo-check was not specified." Harbor never passes
 * that flag for the person. A resumed chat whose history Codex no longer has exits 1
 * with "thread/resume failed: no rollout found for thread id <id>".
 */
export function codexRefusal(printed: string): string | null {
  if (printed.includes('--skip-git-repo-check')) {
    return 'Codex only works in a git repository or a folder you trusted in Codex. Run `git init` in the folder or open it in Codex once, then send again.';
  }
  if (printed.includes('no rollout found for thread id')) {
    return 'Codex no longer has this chat on this Mac (its history was removed), so it cannot carry on here. Start a new chat.';
  }
  return null;
}

/** How one agent is run: its binary, its words, and how its output lines read. */
interface AgentRun {
  find: (env: NodeJS.ProcessEnv) => string | null;
  args: (send: CheckedSend) => string[];
  /**
   * A fresh reader for one run, the last error it saw (for an exit without an end),
   * and what an exit says for an agent whose only end is its exit code.
   */
  reader: () => { read: (line: string) => LineEvent[]; lastError: () => string; exited?: (code: number | null) => LineEvent[] };
  /** A new chat takes the page's id as its own, so the page hears it at once. */
  takesPageId?: boolean;
  /** What the agent reads on stdin (else, or when it answers null, stdin is closed). `uuid` names the line, for `liveInput`. */
  stdin?: (send: CheckedSend, uuid?: string) => string | null;
  /**
   * The agent reads more user lines on stdin while it answers (Claude Code's stream-json
   * input): stdin stays open until a turn ends with none of them waiting, and
   * `ThreadRuns.steer` writes to it.
   */
  liveInput?: boolean;
  /** The agent takes image files itself; else their paths go in the message. */
  seesImages?: boolean;
  /** Its process ends the commands it started when the answer ends (`Runner.endsCommandsWithTurn`). */
  endsCommandsWithTurn?: boolean;
  /** The agent keeps no copy of an image: it is handed the copy Harbor keeps (`KeptImages`). */
  keepsNoImages?: boolean;
  /** The agent can ask the person in the chat (`--permission-prompt-tool`), in every mode but `full` and `plan`. */
  asksInChat?: boolean;
  /** No plan mode of its own: in plan mode its message ends with `PLAN_NOTE`. */
  plansByNote?: boolean;
  /** A refusal the agent prints that Harbor says in plain words instead (see `Runner.refusal`). */
  refusal?: (printed: string) => string | null;
}

/** Claude Code's words start with `-p`; the approval flags go right after it, each one a flag before the next. */
export function withApprovalFlags(args: readonly string[], flags: readonly string[]): string[] {
  return flags.length === 0 ? [...args] : [args[0] ?? '-p', ...flags, ...args.slice(1)];
}

const RUNNABLE: Readonly<Record<string, AgentRun>> = {
  claude: {
    find: claudeOnPath,
    args: claudeArgs,
    reader: () => ({ read: claudeLineReader(), lastError: () => '' }),
    takesPageId: true,
    stdin: claudeStdin,
    liveInput: true,
    seesImages: true,
    asksInChat: true,
  },
  codex: {
    find: codexOnPath,
    args: codexArgs,
    reader: () => {
      const state = newCodexLineState();
      return { read: (line) => readCodexLine(line, state), lastError: () => state.lastError };
    },
    seesImages: true,
    plansByNote: true,
    refusal: codexRefusal,
  },
  // Cursor, Copilot, Gemini CLI and OpenCode: one file each under runners/.
  ...Object.fromEntries(
    Object.entries(RUNNERS).map(([vendor, runner]): [string, AgentRun] => [
      vendor,
      { ...runner, find: (env) => binaryOnPath(runner.binary, env) },
    ])
  ),
};

/** Where a run's events go. */
export type ThreadEventSink = (event: ThreadRunEvent) => void;

/** What a runner needs from the app: the environment the agent runs with, and its clock. */
export interface ThreadRunsOptions {
  /** The environment the CLI runs with (`cliInvocation`): its PATH finds the agent. */
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  killGraceMs?: number;
  /** How long an agent whose answer ended on its own gets to exit; `EXIT_GRACE_MS` when left out. */
  exitGraceMs?: number;
  /** How often, at most, a run says it is still printing; `ALIVE_EVERY_MS` when left out. */
  aliveEveryMs?: number;
  /** How long a run waits for Claude Code's next turn once its last own agent is done; `SETTLE_MS` when left out. */
  settleMs?: number;
  newRunId?: () => string;
  /** Where the page's images are kept: a send takes only these, and a run's go when it ends. */
  attachments?: ImageOwner & { release(paths: readonly string[]): void };
  /** Where an agent's approval questions go; without it nothing is asked (ask mode only reads). */
  approvals?: ApprovalServer;
  /**
   * Where each ask Harbor answered for the person is kept, one JSON row per answer
   * (`AutoAnswerRow`), for a meter to count. No file is written without it.
   */
  autoAnswerLog?: string;
  /** Where the person's plan, as each run reports it, is kept (agent-plan.ts); without it nothing is kept. */
  plans?: AgentPlans;
  /**
   * The agents' added accounts (agent-accounts.ts): a send that names one runs with the
   * agent's home set to that account's folder. Without it every run is on the default account.
   */
  accounts?: AgentAccounts;
  /** Where the tokens each turn used are kept, for an agent whose chat files keep no count (run-usage.ts). */
  usage?: RunUsage;
  /**
   * Where an image goes for an agent that keeps no copy of its own (`KeptImages`): the
   * message names the kept copy, not the message's temp file. Without it, the temp file.
   */
  keptImages?: { keep(path: string): string };
  /**
   * A dev build's test hook (`HARBOR_FAKE_LIMIT=<vendor>`): the next run of this agent
   * ends at once as a usage limit hit, without starting the agent, so the limit relay
   * can be watched. Never set in a packaged app.
   */
  fakeLimit?: string;
}

/** The file the app keeps the asks Harbor answered in: `auto-answers.jsonl` in the Harbor folder. */
export function autoAnswerLogFile(env: NodeJS.ProcessEnv): string {
  return join(harborDir(env), 'auto-answers.jsonl');
}

/**
 * One row of the auto-answer log: when, which chat (the agent's session id), the tool,
 * and why Harbor could answer. Never the command or its input, so nothing typed into a
 * command lands in this file.
 */
export interface AutoAnswerRow {
  at: string;
  sessionId: string;
  tool: string;
  why: ApprovalAuto['why'];
  /** The guardrail an allow-once lifted; null for a chat's own "Allow for this chat" and for a read-only command. */
  ruleId: string | null;
}

/** Past this size the log moves to `auto-answers.1.jsonl`, replacing the one there. */
const AUTO_LOG_MAX_BYTES = 512 * 1024;

/** Append one row. Best-effort: an answer the log cannot keep still stands. */
function keepAutoAnswer(file: string, row: AutoAnswerRow): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      if (statSync(file).size > AUTO_LOG_MAX_BYTES) renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'));
    } catch {
      // No file yet: the append creates it.
    }
    appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // best-effort.
  }
}

interface Run {
  runId: string;
  threadId: string;
  child: ChildProcess;
  emit: ThreadEventSink;
  /** The done event went out: nothing more is sent for this run. */
  finished: boolean;
  timer: NodeJS.Timeout;
  killTimer: NodeJS.Timeout | null;
  /** Settles when the agent's process is gone. */
  exited: Promise<void>;
  /** The run's approval cards, when its agent asks in the chat. */
  gate: OpenGate | null;
  /** The agent's vendor id. */
  vendor: string;
  /** The folder the agent runs in. */
  cwd: string;
  /**
   * For an agent that reads more lines while it answers (`liveInput`): the uuids of the
   * lines written and not yet taken in by a finished turn, and whether stdin is still
   * open. Null for any other agent.
   */
  live: { waiting: Set<string>; open: boolean } | null;
  /** What a page that lost the run gets back (`rejoin`): the send, and the events so far. */
  sent: Omit<ThreadRunning, 'runId' | 'vendor' | 'events'>;
  events: ThreadRunEvent[];
  /**
   * A new chat's own id, once its agent said one other than the page's (Codex, Cursor,
   * OpenCode): the list shows the chat under it while the first answer runs.
   */
  sessionId: string | null;
  /** A page open on the chat under `sessionId` that rejoined the run: it hears each event under that id too. */
  alias: { id: string; emit: ThreadEventSink } | null;
  /** Claude Code's own agents still working (`task` events): an answer that ends while one works goes on. */
  agents: Set<string>;
  /**
   * Set once an answer ended with an agent still working and the last one is done: if
   * Claude Code takes no further turn by then, the run ends as it was.
   */
  settle: NodeJS.Timeout | null;
  /** An answer ended while an agent of Claude Code's own still worked: the run went on. */
  held: boolean;
  /** The newest `rate_limit_info` Claude Code sent in this run, for telling a limit end (limit-end.ts). */
  rateLimit: unknown;
  /** Dev only (`HARBOR_FAKE_LIMIT`): the run ends as if its usage ran out. */
  fakeLimit: boolean;
  /** The added account it runs on (agent-accounts.ts); undefined for the default one. */
  account: string | undefined;
}

/** The most events a run keeps for a page that rejoins it; the oldest go first past this. */
export const MAX_REJOIN_EVENTS = 2_000;

/** The events a page rebuilds a running answer from: what the chat shows, not pings, plans or the end. */
const REJOIN_KINDS: ReadonlySet<ThreadRunEvent['kind']> = new Set<ThreadRunEvent['kind']>([
  'session',
  'text',
  'text-delta',
  'tool',
  'harbor-saved',
  'plan',
  'approval',
  'approval-done',
  'approval-auto',
]);

/** What starts a turn the agent takes by itself after its answer ended (`reopen`). */
const OWN_TURN_KINDS: ReadonlySet<LineEvent['kind']> = new Set<LineEvent['kind']>(['text', 'text-delta', 'tool', 'compacting']);

/** Why "Send now" cannot reach the running agent: it goes as the next turn instead. */
export const notLive = (vendor: string): string =>
  `${agentName(vendor)} cannot take a message while it works, so Harbor sends it as the next turn.`;
/** The answer ended before the words could go to it. */
export const ANSWER_ENDED = 'The answer already ended, so this goes as the next turn.';

/** The agent runs the page started: at most one per thread. */
export class ThreadRuns {
  private readonly runs = new Map<string, Run>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly aliveEveryMs: number;
  private readonly settleMs: number;
  private readonly exitGraceMs: number;
  private readonly newRunId: () => string;
  private readonly attachments: ThreadRunsOptions['attachments'];
  private readonly approvals: ApprovalServer | undefined;
  private readonly autoAnswerLog: string | undefined;
  private readonly plans: AgentPlans | undefined;
  private readonly accounts: AgentAccounts | undefined;
  private readonly usage: RunUsage | undefined;
  private readonly keptImages: ThreadRunsOptions['keptImages'];
  /** Cleared once used: only the next run of that agent ends on the made-up limit. */
  private fakeLimit: string | undefined;
  /** Each chat's "Allow for this chat" answers, kept across its runs while the app runs. */
  private readonly grants = new Map<string, ChatGrants>();
  /** How many asks Harbor answered in each chat since the app started. */
  private readonly autoCounts = new Map<string, number>();

  constructor(options: ThreadRunsOptions) {
    this.env = options.env;
    this.timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.aliveEveryMs = options.aliveEveryMs ?? ALIVE_EVERY_MS;
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
    this.newRunId = options.newRunId ?? randomUUID;
    this.attachments = options.attachments;
    this.approvals = options.approvals;
    this.autoAnswerLog = options.autoAnswerLog;
    this.plans = options.plans;
    this.accounts = options.accounts;
    this.usage = options.usage;
    this.keptImages = options.keptImages;
    this.fakeLimit = options.fakeLimit;
  }

  /** The person's plan for an agent as its newest run reported it; null when none did. */
  agentPlan(vendor: unknown, account?: unknown): AgentPlanUsage | null {
    return this.plans?.get(vendor, account) ?? null;
  }

  /**
   * "Send now" while the agent answers: write the words to the running agent's stdin as
   * one more user line. Claude Code reads it after its current step and answers it in
   * the same turn, or in a turn of its own right after. Any other agent, a run that has
   * ended, or one whose stdin is closed answers `live: false`: the page then sends the
   * words as the next turn.
   */
  steer(request: unknown): ThreadSteerReply {
    if (!isObject(request)) return { ok: false, error: 'Harbor could not send this: the message was not given.', live: false };
    const { threadId, text } = request;
    if (typeof threadId !== 'string') return { ok: false, error: 'Harbor could not send this: that is not a thread id.', live: false };
    if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: 'Write a message first.', live: false };
    if (text.length > MAX_SEND_TEXT) {
      return {
        ok: false,
        error: `This message is too long to send: keep it under ${MAX_SEND_TEXT.toLocaleString('en-US')} characters.`,
        live: false,
      };
    }
    const run = this.runs.get(threadId);
    if (run === undefined || run.finished) return { ok: false, error: ANSWER_ENDED, live: false };
    if (run.live === null) return { ok: false, error: notLive(run.vendor), live: false };
    const stdin = run.child.stdin;
    if (!run.live.open || stdin === null || stdin.destroyed || stdin.writableEnded) {
      return { ok: false, error: ANSWER_ENDED, live: false };
    }
    const uuid = randomUUID();
    run.live.waiting.add(uuid);
    stdin.write(claudeUserLine(text, threadId, uuid));
    return { ok: true };
  }

  /** The chat's grants, made on first use. */
  private grantsOf(threadId: string): ChatGrants {
    let grants = this.grants.get(threadId);
    if (grants === undefined) {
      grants = new ChatGrants();
      this.grants.set(threadId, grants);
    }
    return grants;
  }

  /** How many asks Harbor has answered for the person in this chat since the app started. */
  autoAnswers(threadId: string): number {
    return this.autoCounts.get(threadId) ?? 0;
  }

  /** Count one ask Harbor answered, keep it in the log, and say it in the chat. */
  private noteAuto(threadId: string, auto: Omit<ApprovalAuto, 'count'>): ApprovalAuto {
    const count = this.autoAnswers(threadId) + 1;
    this.autoCounts.set(threadId, count);
    if (this.autoAnswerLog !== undefined) {
      keepAutoAnswer(this.autoAnswerLog, { at: auto.at, sessionId: threadId, tool: auto.tool, why: auto.why, ruleId: auto.rule?.id ?? null });
    }
    return { ...auto, count };
  }

  /**
   * "Ask next time" on a chat's "Harbor allowed" line: forget that grant, so the same
   * call in this chat shows a card again. False when the chat holds no such grant.
   */
  forgetGrant(request: unknown): { ok: boolean } {
    if (typeof request !== 'object' || request === null) return { ok: false };
    const { threadId, grantId } = request as Record<string, unknown>;
    if (typeof threadId !== 'string' || typeof grantId !== 'string') return { ok: false };
    return { ok: this.grants.get(threadId)?.forget(grantId) ?? false };
  }

  /**
   * Waits until a stopped run's agent has exited, so a message sent right after Stop
   * ("Send now") does not meet "still answering". A run still answering is not waited on.
   */
  async waitForExit(threadId: unknown): Promise<void> {
    if (typeof threadId !== 'string') return;
    const run =
      this.runs.get(threadId) ??
      [...this.runs.values()].find((each) => each.sessionId === threadId);
    if (run === undefined || !run.finished) return;
    // A stopped agent was sent SIGTERM and goes within the kill grace. One whose answer
    // ended on its own is still running its exit hooks: killed at the kill grace, it lost
    // Harbor's session report, and the next agent started beside it on the same chat.
    const grace = run.killTimer !== null ? this.killGraceMs + 1_000 : this.exitGraceMs;
    if (await this.exitsWithin(run, grace)) return;
    // Its answer ended but its agent never exited (a Mac that slept mid-turn): it answers no
    // more, so it is killed and the chat freed. Kept, it turned every send away as "still
    // answering" while `rejoin` found nothing to show, and the page re-sent forever.
    if (this.runs.get(run.threadId) === run) this.runs.delete(run.threadId);
    this.end(run, STOPPED);
    await this.exitsWithin(run, this.killGraceMs + 1_000);
  }

  /** Whether the run's agent exits within `ms`. */
  private exitsWithin(run: Run, ms: number): Promise<boolean> {
    return Promise.race([
      run.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref()),
    ]);
  }

  /**
   * The run going in this thread: by the id the page sent it under, or by the id a new
   * chat's agent gave it. The list shows a new Codex chat under Codex's id while its
   * first answer runs; known only by the page's id, a send there started a second
   * agent in the same chat, and the chat showed no answer running. Under the agent's
   * id only while it answers: once it ended, the chat goes on there.
   */
  private runOf(threadId: string): Run | undefined {
    return this.runs.get(threadId) ?? [...this.runs.values()].find((run) => !run.finished && run.sessionId === threadId);
  }

  /** Every chat with an answer running: under its own id once a new chat's agent said one. */
  running(): RunningThread[] {
    return [...this.runs.values()]
      .filter((run) => !run.finished)
      .map((run) => ({ threadId: run.sessionId ?? run.threadId, vendor: run.vendor, cwd: run.cwd }));
  }

  /** Whether a run is going in this thread. */
  isRunning(threadId: string): boolean {
    return this.runOf(threadId) !== undefined;
  }

  /**
   * The answer running in this thread, for a page that lost it (a reload): what was
   * sent and the events so far. Its further events go to `emit` from now on, in place
   * of the sink it had. Null when nothing runs there, or the run already ended.
   */
  rejoin(threadId: unknown, emit: ThreadEventSink): ThreadRunning | null {
    if (typeof threadId !== 'string') return null;
    const run = this.runOf(threadId);
    if (run === undefined || run.finished) return null;
    if (run.threadId === threadId) {
      run.emit = emit;
      return { runId: run.runId, vendor: run.vendor, ...run.sent, events: [...run.events] };
    }
    // A page on the chat under the agent's own id: it hears the run under that id, and
    // the page that sent it (its New chat page) still hears it under its own.
    run.alias = { id: threadId, emit };
    return { runId: run.runId, vendor: run.vendor, ...run.sent, events: run.events.map((event) => ({ ...event, threadId })) };
  }

  /** One event to the run's page, and under the agent's id to a page that rejoined it there. */
  private emitTo(run: Run, event: ThreadRunEvent): void {
    run.emit(event);
    run.alias?.emit({ ...event, threadId: run.alias.id });
  }

  /** One event of a run to its page, kept for a page that rejoins it later (`rejoin`). */
  private say(run: Run, event: ThreadRunEvent): void {
    if (REJOIN_KINDS.has(event.kind)) {
      if (event.kind === 'text-delta') {
        // Coalesce streaming deltas by key so long replies never evict earlier
        // session/tool/text/approval events out of the rejoin buffer.
        const existing = run.events.find(
          (kept): kept is Extract<ThreadRunEvent, { kind: 'text-delta' }> =>
            kept.kind === 'text-delta' && kept.key === event.key
        );
        if (existing !== undefined) {
          const idx = run.events.indexOf(existing);
          run.events[idx] = { ...existing, text: existing.text + event.text };
        } else {
          run.events.push(event);
        }
      } else {
        // Finished words stand for the growing words they replace: those deltas go.
        const replaced = event.kind === 'text' ? (event.replaces ?? []) : [];
        if (replaced.length > 0) {
          run.events = run.events.filter((kept) => kept.kind !== 'text-delta' || !replaced.includes(kept.key));
        }
        run.events.push(event);
      }
      if (run.events.length > MAX_REJOIN_EVENTS) run.events.splice(0, run.events.length - MAX_REJOIN_EVENTS);
    }
    this.emitTo(run, event);
  }

  /**
   * Send the page's message to the thread's agent, and stream its reply to `emit`.
   * Answers at once: the run id, or why nothing was sent.
   */
  send(request: unknown, emit: ThreadEventSink): ThreadSendReply {
    const asked = checkSendRequest(request, this.attachments);
    if ('error' in asked) return { ok: false, error: asked.error };
    // A Claude Code chat runs where its history is, never as a second chat in another folder.
    const placed = asked.vendor === 'claude' ? claudeSendFolder(this.env, asked, isDirectory) : { cwd: asked.cwd };
    if ('error' in placed) {
      this.attachments?.release(asked.images);
      return { ok: false, error: placed.error };
    }
    const checked: CheckedSend = placed.cwd === asked.cwd ? asked : { ...asked, cwd: placed.cwd };
    const { id, vendor, cwd, newChat } = checked;
    const agent = RUNNABLE[vendor];
    if (agent === undefined) {
      const name = agentName(vendor);
      return { ok: false, error: `Writing to ${name} from Harbor is not built yet. Open the chat in ${name} to carry on.` };
    }
    if (this.isRunning(id)) return { ok: false, error: stillAnswering(vendor) };
    // `HARBOR_FAKE_LIMIT`: this run answers as usual, then ends as if its usage ran out.
    const fakeLimit = this.fakeLimit === vendor;
    if (fakeLimit) this.fakeLimit = undefined;
    const binary = agent.find(this.env);
    if (binary === null) return { ok: false, error: agentMissing(vendor) };
    // The account the chat runs on: its home variable set to that account's folder.
    const asAccount = runAccountOf(request);
    const accountEnv =
      asAccount === undefined
        ? { env: this.env }
        : (this.accounts?.envFor(vendor, asAccount, this.env) ?? {
            error: 'This Harbor cannot run an agent on another account yet. Restart Harbor, then send again.',
          });
    if ('error' in accountEnv) {
      this.attachments?.release(asked.images);
      return { ok: false, error: accountEnv.error };
    }

    const runId = this.newRunId();
    const reader = agent.reader();
    const startedAt = new Date().toISOString();
    // An agent that keeps no copy of an image is handed the copy Harbor keeps, so its chat
    // can show it after the message's temp folder goes.
    const handed =
      agent.keepsNoImages === true && checked.images.length > 0 && this.keptImages !== undefined
        ? { ...checked, images: checked.images.map((path) => this.keptImages?.keep(path) ?? path) }
        : checked;
    // An agent that cannot take an image file gets the paths in its message instead.
    const withImages = agent.seesImages === true ? handed : withImagePaths(handed);
    // An agent with no plan mode of its own is asked for a plan in words.
    const send = agent.plansByNote === true ? withPlanNote(withImages) : withImages;
    // An agent that reads more lines while it answers names each one, to know when all were taken in.
    const firstLine = agent.liveInput === true ? randomUUID() : undefined;
    let input: string | null;
    try {
      input = agent.stdin?.(send, firstLine) ?? null;
    } catch (err) {
      this.attachments?.release(checked.images);
      return { ok: false, error: `Harbor could not read an attached image: ${err instanceof Error ? err.message : String(err)}` };
    }
    // The person answers what needs their OK in the chat; `full` asks nothing, and
    // `plan` changes nothing (its plan comes back as the plan, not as a card), and a
    // second opinion (`lookOnly`) is never asked to change anything: what needs an OK is refused.
    const usedStops = new Set<string>();
    const gate =
      agent.asksInChat === true && checked.mode !== 'full' && checked.mode !== 'plan' && checked.lookOnly !== true
        ? (this.approvals?.open({
            cwd,
            onAsk: (approval) => {
              // An ask after the answer ended starts a turn the agent took by itself.
              if (run.finished && !this.reopen(run, 'tool')) return;
              this.say(run, { runId: run.runId, threadId: id, kind: 'approval', approval });
            },
            onSettled: (approvalId, decision) => {
              if (!run.finished) this.say(run, { runId: run.runId, threadId: id, kind: 'approval-done', approvalId, decision });
            },
            // A Harbor guardrail in Hold may be why it asks: the hook wrote the stop down
            // under this chat's session id (the thread id Claude Code runs as).
            ruleFor: (request) => heldRule(guardStopFiles(this.env), id, cwd, request, { used: usedStops }),
            // A yes the person gave before answers the ask: "Allow for this chat" in an
            // earlier run of this chat, or their `harbor allow-once` for this exact call.
            grants: this.grantsOf(id),
            liftedFor: (request) => liftedGrant(guardStopFiles(this.env), id, cwd, request, { used: usedStops }),
            onAuto: (auto) => {
              const counted = this.noteAuto(id, auto);
              if (!run.finished) this.say(run, { runId: run.runId, threadId: id, kind: 'approval-auto', auto: counted });
            },
          }) ?? null)
        : null;
    const child = spawn(binary, withApprovalFlags(agent.args(send), gate?.args ?? []), {
      cwd,
      // PWD too: a child keeps the app's PWD otherwise, and an agent that reads
      // its folder from it (OpenCode) would work in the wrong place.
      env: oneTurnEnv({ ...leftOffEnv(accountEnv.env, checked), PWD: cwd }, agent.endsCommandsWithTurn === true),
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const live =
      agent.liveInput === true && input !== null && child.stdin !== null
        ? { waiting: new Set(firstLine === undefined ? [] : [firstLine]), open: true }
        : null;
    if (input !== null && child.stdin !== null) {
      // An agent that exits before reading it closes the pipe: its exit says why, not this.
      child.stdin.on('error', () => undefined);
      // An agent that takes more lines keeps its stdin open until its turns are done.
      if (live !== null) child.stdin.write(input);
      else child.stdin.end(input);
    }
    let exitedNow: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      exitedNow = resolve;
    });
    // The run's images go once the agent is gone.
    const gone = (): void => {
      if (checked.images.length > 0) this.attachments?.release(checked.images);
      exitedNow();
    };
    const run: Run = {
      runId,
      threadId: id,
      child,
      emit,
      finished: false,
      timer: setTimeout(() => this.end(run, timedOut(vendor)), this.timeoutMs),
      killTimer: null,
      exited,
      gate,
      vendor,
      cwd,
      live,
      sent: { startedAt, text: checked.text, mode: checked.mode, model: checked.model, effort: checked.effort ?? null },
      events: [],
      sessionId: null,
      alias: null,
      agents: new Set(),
      settle: null,
      held: false,
      rateLimit: undefined,
      fakeLimit,
      account: asAccount,
    };
    this.runs.set(id, run);
    // Claude Code, Copilot and Gemini CLI take the page's id as their own for a new
    // chat; Codex, Cursor and OpenCode say their own when they start. Said once the agent
    // prints: one that refused at once (Gemini CLI in a folder it does not trust) made no
    // chat, and the page then opened a chat that was never there.
    let pageIdUnsaid = newChat && agent.takesPageId === true;

    let pending = '';
    let stderr = '';
    // The chat's id as the agent knows it: the page's, until a new chat says its own.
    let chatId = id;
    // The calls that were Harbor saves: only their results go to the page.
    const saves = new Set<string>();
    const deliver = (events: LineEvent[]): void => {
      for (const event of events) {
        if (event.kind === 'tool' && event.saved?.call) saves.add(event.saved.call);
        if (event.kind === 'harbor-saved' && !saves.delete(event.call)) continue;
        // What a turn used is kept for the Thread panel, never shown as words.
        if (event.kind === 'usage') {
          this.usage?.note(vendor, chatId, { at: startedAt, model: event.model, ...event.tokens });
          continue;
        }
        // The plan's sign-in and limits are kept, but never shown as words in the chat.
        if (event.kind === 'account' || event.kind === 'rate-limit') {
          if (event.kind === 'rate-limit') run.rateLimit = event.info;
          const plan =
            event.kind === 'account'
              ? this.plans?.noteBilling(vendor, claudeBillingOf(event.apiKeySource, accountEnv.env), asAccount)
              : this.plans?.noteRateLimit(vendor, event.info, asAccount);
          if (plan && !run.finished) this.say(run, { runId: run.runId, threadId: id, kind: 'agent-plan', plan });
          continue;
        }
        // Claude Code may take a turn of its own after the answer ended: a background command
        // it started (CI it watches, a dev server) finished. Dropped, the agent worked on, even
        // merged, while the chat showed it idle. The run opens again under a new id instead.
        if (run.finished && !this.reopen(run, event.kind)) return;
        if (event.kind === 'task') {
          if (event.open) run.agents.add(event.id);
          else if (run.agents.delete(event.id) && run.agents.size === 0 && run.held) this.settleLater(run);
          continue;
        }
        // Anything else: Claude Code took its next turn.
        if (run.settle !== null) {
          clearTimeout(run.settle);
          run.settle = null;
        }
        if (run.held && event.kind !== 'done' && event.kind !== 'session') {
          run.held = false;
        }
        // Compacting is the next turn's start: the run now ends at that turn's end. The page
        // says so, and does not call the quiet while the summary is written stuck.
        if (event.kind === 'compacting') {
          this.say(run, { runId: run.runId, threadId: id, kind: 'compacting' });
          continue;
        }
        if (event.kind === 'done') {
          // Words sent while it worked and not yet taken in: their turn follows, so the run goes on.
          // Only on a successful turn: a failed turn must surface its error immediately.
          if (event.ok && this.moreToCome(run, event)) continue;
          // An agent of its own still works: Claude Code takes another turn when it is done.
          if (event.ok && run.agents.size > 0 && run.live?.open === true) {
            run.held = true;
            continue;
          }
          this.finish(run, event.ok, event.error);
          return;
        }
        // A resumed chat keeps the id the page has; only a new one learns the agent's.
        if (event.kind === 'session' && !newChat) continue;
        if (event.kind === 'session') {
          chatId = event.sessionId;
          if (event.sessionId !== id) run.sessionId = event.sessionId;
        }
        this.say(run, { runId: run.runId, threadId: id, ...event });
      }
    };
    const readLine = (line: string): void => deliver(reader.read(line));
    child.stdout?.setEncoding('utf8');
    // Any output at all, shown or not (thinking, pings, a sub-agent), says the agent is
    // alive: the page hears so at most every `aliveEveryMs` (a quick run never), for its
    // "may be stuck" line, which counts from the send until then.
    let aliveAt = Date.now();
    child.stdout?.on('data', (chunk: string) => {
      const now = Date.now();
      // The limit counts from the agent's last output: a long turn, or a chat compacting, works on.
      if (!run.finished) run.timer.refresh();
      if (!run.finished && now - aliveAt >= this.aliveEveryMs) {
        aliveAt = now;
        this.say(run, { runId: run.runId, threadId: id, kind: 'alive' });
      }
      // Claude Code's next turn after its own agent is done may start with nothing shown
      // (thinking, a tool call still streaming): the wait counts from its last word, not
      // from the agent's end, or a long think was cut off as the end of the answer.
      if (run.settle !== null && !run.finished) this.settleLater(run);
      if (pageIdUnsaid && !run.finished) {
        pageIdUnsaid = false;
        this.say(run, { runId: run.runId, threadId: id, kind: 'session', sessionId: id });
      }
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) readLine(line);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4 * STDERR_TAIL);
    });
    child.on('error', (err) => {
      run.gate?.close();
      clearTimeout(run.timer);
      if (run.killTimer !== null) clearTimeout(run.killTimer);
      if (this.runs.get(id) === run) this.runs.delete(id);
      gone();
      this.finish(run, false, `${agentName(vendor)} could not start: ${err.message}`);
    });
    child.on('close', (code: number | null) => {
      if (pending !== '') readLine(pending);
      pending = '';
      // The agent is gone: its gate and the run's config file go with it.
      run.gate?.close();
      clearTimeout(run.timer);
      if (run.killTimer !== null) clearTimeout(run.killTimer);
      if (this.runs.get(id) === run) this.runs.delete(id);
      gone();
      if (reader.exited !== undefined) deliver(reader.exited(code));
      // An answer that ended well and went on for an agent stays a good answer.
      if (run.held) this.finish(run, true);
      const tail = stderr.trim().slice(-STDERR_TAIL);
      // A refusal Harbor knows is matched on all the stderr kept, not the tail cut mid-word.
      const refused = agent.refusal?.(`${reader.lastError()}\n${stderr}`) ?? null;
      this.finish(run, false, refused ?? (reader.lastError() || tail || noReply(vendor)));
    });
    return { ok: true, runId };
  }

  /**
   * The person's answer to one approval card. False when the run is over or the card
   * no longer waits (answered already, or timed out).
   */
  answerApproval(request: unknown): { ok: boolean } {
    if (typeof request !== 'object' || request === null) return { ok: false };
    const { runId, approvalId, decision, reason } = request as Record<string, unknown>;
    if (typeof runId !== 'string' || typeof approvalId !== 'string') return { ok: false };
    if (decision !== 'allow' && decision !== 'allow-always' && decision !== 'deny') return { ok: false };
    if (reason !== undefined && typeof reason !== 'string') return { ok: false };
    for (const run of this.runs.values()) {
      if (run.runId === runId && !run.finished && run.gate !== null) {
        return { ok: run.gate.gate.answer(approvalId, decision, reason) };
      }
    }
    return { ok: false };
  }

  /** Stop the run in this thread: the page hears "Stopped." at once. */
  stop(threadId: unknown): { ok: boolean } {
    if (typeof threadId !== 'string') return { ok: false };
    const run = this.runOf(threadId);
    if (run === undefined || run.finished) return { ok: false };
    this.end(run, STOPPED);
    return { ok: true };
  }

  /** Stop every run: the app is quitting. */
  stopAll(): void {
    for (const run of [...this.runs.values()]) this.end(run, STOPPED);
  }

  /**
   * Open a finished run again when its agent starts a turn of its own: true when it did.
   * Only while its agent still runs and no send waits to replace it (`waitForExit` takes
   * it out of the list), and only for what a turn shows. The new id keeps the page from
   * taking it for the answer that ended; the page asks for it (`rejoin`) and shows it.
   */
  private reopen(run: Run, kind: LineEvent['kind']): boolean {
    if (!OWN_TURN_KINDS.has(kind)) return false;
    if (this.runs.get(run.threadId) !== run || run.killTimer !== null) return false;
    if (run.child.exitCode !== null || run.child.signalCode !== null) return false;
    run.finished = false;
    run.runId = this.newRunId();
    run.events = [];
    run.held = false;
    run.sent = { ...run.sent, startedAt: new Date().toISOString(), text: '', own: true };
    run.timer.refresh();
    return true;
  }

  /** Tell the page the run is over, then kill it: SIGTERM, and SIGKILL if it lingers. */
  private end(run: Run, error: string): void {
    this.finish(run, false, error);
    clearTimeout(run.timer);
    if (run.killTimer !== null || run.child.exitCode !== null || run.child.signalCode !== null) return;
    run.child.kill('SIGTERM');
    run.killTimer = setTimeout(() => {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
    }, this.killGraceMs);
    // The app may quit before the grace runs out; the timer must not keep it open.
    run.killTimer.unref();
  }

  /**
   * Whether a turn's end leaves words the person sent while it worked still waiting, so
   * another turn follows: the turn lists the lines it took in (`consumed`); a Claude
   * Code too old to list them says how many sends still wait (`queued`) instead.
   */
  private moreToCome(run: Run, end: Extract<LineEvent, { kind: 'done' }>): boolean {
    if (run.live === null || !run.live.open) return false;
    if (end.consumed !== undefined) {
      for (const uuid of end.consumed) run.live.waiting.delete(uuid);
      return run.live.waiting.size > 0;
    }
    if ((end.queued ?? 0) > 0) return true;
    run.live.waiting.clear();
    return false;
  }

  /** The last agent of an answer that went on is done: the run ends unless Claude Code takes its next turn soon. */
  private settleLater(run: Run): void {
    if (run.settle !== null) clearTimeout(run.settle);
    run.settle = setTimeout(() => {
      run.settle = null;
      // Words sent while it worked and not yet taken in: their turn follows and ends the run.
      if ((run.live?.waiting.size ?? 0) > 0) return;
      this.finish(run, true);
    }, this.settleMs);
    run.settle.unref();
  }

  /** The run's one done event. */
  private finish(run: Run, answered: boolean, reason?: string): void {
    if (run.finished) return;
    // `HARBOR_FAKE_LIMIT`: whatever happened, the run ends as if its usage ran out.
    const fake = run.fakeLimit && reason !== STOPPED ? fakeLimitEnd(run.vendor, new Date(), run.account) : null;
    const ok = fake === null && answered;
    const error = fake?.error ?? reason;
    run.finished = true;
    if (run.settle !== null) clearTimeout(run.settle);
    // Nothing more goes to an agent that reads lines while it answers: closing its stdin lets it exit.
    if (run.live?.open === true) {
      run.live.open = false;
      if (run.child.stdin !== null && !run.child.stdin.destroyed) run.child.stdin.end();
    }
    // Cards still waiting are a no. The gate itself stays until the agent exits: a turn it
    // takes by itself later (`reopen`) may still ask.
    run.gate?.gate.endAnswer();
    // A run you stopped did not run out, whatever Claude Code said before.
    const ended = ok || error === STOPPED ? null : limitEndOf(run.vendor, error, run.rateLimit, this.plans?.get(run.vendor, run.account));
    // The account that ran out goes with it, so the relay can try the agent's other account first.
    const limit = fake?.limit ?? (ended !== null && run.account !== undefined ? { ...ended, account: run.account } : ended);
    this.emitTo(run, {
      runId: run.runId,
      threadId: run.threadId,
      kind: 'done',
      ok,
      ...(ok || error === undefined ? {} : { error }),
      ...(limit === null ? {} : { limit }),
    });
  }
}
