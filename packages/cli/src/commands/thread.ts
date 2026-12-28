// `harbor thread <sessionId>`: one thread's whole chat, for the Threads page.
// For a Claude Code or Codex session it reads the agent's own transcript (the
// person's typed prompts and the agent's replies, nothing else); for any other
// agent, or when that file is gone, it falls back to the prompts and reply the
// hooks kept in the handoff snapshot. Harbor's memory events come from the recall log, at
// their real times. What the guard stopped comes from its local stop log. What
// Harbor learned from the session is the one question asked of the Harbor app
// (`GET /context/session-learnings`). The chat never waits on it: once the
// transcript is read the answer gets `THREAD_LEARNED_GRACE_MS` more, and
// without it the chat comes back with `learned: null` and `learnedLate: true`,
// for the caller to ask again with `--wait-learned` (the full timeout). Writes nothing.

import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { listSessionLearnings, signedInSession, type SessionLearning } from '../console-api.js';
import { ConsoleUsageError, oneLine } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { guardStopsFile, guardStopsOldFile, handoffDir, recallOutcomesFile } from '../paths.js';
import { lines, transcriptRoots } from '../transcripts.js';
import { billingFiles, claudeBilling, codexBilling, codexRateLimits, geminiBilling, type BillingFiles, type PlanLimit, type ThreadBilling } from '../agent-billing.js';
import { claudeContextWindow } from '../model-context.js';
import { splitInjected, type PeerNote } from './thread-injected.js';
import { tokenCount, usageTally, type ThreadContext, type ThreadUsage, type UsageEntry } from './thread-usage.js';
import {
  claudeImageSources,
  codexImageSources,
  describeImages,
  imageRef,
  readImage,
  validImageRef,
  type ImageSource,
  type ThreadImage,
  type ThreadImageData,
} from './thread-images.js';
import { compactionsFromLines, type ThreadCompaction, type ThreadPlanItem } from './thread-compactions.js';
import { prTracker, type PrTracker, type ThreadPr } from './thread-prs.js';
import { workTracker, type WorkingIn, type WorkTracker } from './thread-working.js';
import { backgroundTally, liveClaudeSessions, type ThreadBackgroundTask } from './thread-background.js';
import { stepDetail, subagentTally, type FoundSubagent, type SubagentTally, type ThreadSubagent } from './thread-subagents.js';
import { howTosFromCodexLines, howTosFromLines, type FoundHowTo, type ThreadHowTo } from './thread-howtos.js';
import {
  AGENT_STORE_VENDORS,
  copilotSessionsDir,
  findAgentRecord,
  personImages,
  readAgentRecord,
  recordPlace,
  splitAttachedImages,
  type AgentRecord,
  type AgentStores,
  type AgentStoreVendor,
  type AgentThread,
} from './thread-agents.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';
import { resolveOpenCodePaths } from '../providers/opencode-paths.js';
import { antigravityHome } from '../antigravity-chats.js';
import { antigravitySubagents } from '../antigravity-subagents.js';
// The hooks' split of a message into the chat Harbor carried in and the person's own words, so
// the terminal shows a carried chat the way capture reads it. `../../hooks/` is the package-root
// build output, from both `src/commands/` and `dist/commands/`, as `doctor.ts` imports it; kept on
// one line so the directive stays on the specifier.
// @ts-expect-error: a plain `.mjs` with no types, typed by `CarriedSplit` below.
// prettier-ignore
import { splitCarried as untypedSplitCarried } from '../../hooks/_carried.mjs';
// @ts-expect-error - a plain `.mjs` hook module with no types, typed where it is used below.
// prettier-ignore
import { planFromLine as untypedPlanFromLine } from '../../hooks/_kept-work.mjs';

/** A message split by `hooks/_carried.mjs`: what Harbor carried in (null for none), and the person's words. */
type CarriedSplit = (text: string) => { carried: string | null; rest: string };
const splitCarried = untypedSplitCarried as CarriedSplit;
const planFromLine = untypedPlanFromLine as (line: string) => ThreadPlanItem[] | null;

/**
 * The agent's own plan in a transcript's lines: its last to-do list, any agent's spelling
 * (`hooks/_kept-work.mjs`). Null when it wrote none, or cleared the last one.
 */
export async function planFromLines(source: AsyncIterable<string> | Iterable<string>): Promise<ThreadPlanItem[] | null> {
  let plan: ThreadPlanItem[] | null = null;
  for await (const line of source) {
    const items = planFromLine(line);
    if (items !== null) plan = items.length > 0 ? items : null;
  }
  return plan;
}

export type { ThreadContext, ThreadUsage, ThreadUsageTurn, UsageTokens } from './thread-usage.js';
export type { PlanLimit, ThreadBilling } from '../agent-billing.js';
export type { ThreadImage, ThreadImageData } from './thread-images.js';
export type { ThreadHowTo } from './thread-howtos.js';
export type { ThreadSubagent, ThreadSubagentStep, ThreadSubagentStatus } from './thread-subagents.js';
export type { ThreadBackgroundTask } from './thread-background.js';

/** The most messages one answer carries: the newest ones. */
export const THREAD_MESSAGES_MAX = 400;

/**
 * The most characters one message carries. A longer agent reply keeps its end (its
 * conclusion) after a "…"; a longer message from the person keeps its start.
 */
export const THREAD_TEXT_MAX = 20_000;

/** The longest session id taken. Agents' ids are UUIDs or close to it. */
const ID_MAX = 120;

export interface ThreadMessage {
  readonly role: 'user' | 'agent';
  readonly text: string;
  /** When it was said, ISO, or null when the source does not say. */
  readonly at: string | null;
  /**
   * The images the person put in this message, in order: what each is, never its bytes
   * (`harbor thread <id> --image <ref>` prints those). Left out when there are none.
   */
  readonly images?: readonly ThreadImage[];
  /**
   * True when the person sent it while the agent was working, and the agent took it into
   * the turn it was in (Claude Code's queued message, `steeredRow`). Left out otherwise.
   */
  readonly steered?: true;
  /**
   * The tools the agent used in this reply, in order, each placed in its words: the page
   * draws them between the paragraphs, as it does while the reply streams. Read from Claude
   * Code transcripts; left out when there are none.
   */
  readonly steps?: readonly ThreadStep[];
}

/** One tool call in an agent's reply. */
export interface ThreadStep {
  readonly name: string;
  /** The command, file, pattern or address it was given, on one short line; empty when none. */
  readonly detail: string;
  /** Where in the message's `text` it came: how many characters were said before it. */
  readonly offset: number;
}

/** The most tool calls one message carries: the first ones. */
export const THREAD_STEPS_MAX = 1_000;

/** One moment Harbor's memory reached the session, from the recall log. */
export interface MemoryEvent {
  /** `delivered`: the first prompt; `delivered-delta`: what changed; `redelivered-after-compact`: after compaction. */
  readonly kind: 'start' | 'update' | 'afterCompact';
  readonly at: string;
}

export type { CompactionKept, ThreadCompaction, ThreadPlanItem } from './thread-compactions.js';

/** Something that happened in the chat between messages: Harbor's memory reaching it, or the agent compacting it. */
export type ThreadEvent = MemoryEvent | ThreadCompaction;

/** How long `harbor thread --wait-learned` waits for Harbor to say what it learned. The chat comes back either way. */
export const THREAD_LEARNED_TIMEOUT_MS = 3000;

/** How long a plain `harbor thread` waits for that answer once the chat is read: a slow server never holds the chat. */
export const THREAD_LEARNED_GRACE_MS = 150;

/** The most guard stops one answer carries: the newest. */
export const THREAD_BLOCKED_MAX = 200;

/**
 * Something Harbor learned from this session, placed in the chat. `messageIndex` is
 * the index in `messages` of the person's message it came from: the one whose words
 * it was read from when Harbor kept them (`said`), else the last one before it was
 * captured. Null when no message fits.
 */
export interface ThreadLearning extends SessionLearning {
  readonly messageIndex: number | null;
}

/** One call Harbor's guard stopped in this session, from its local stop log. */
export interface ThreadBlock {
  readonly at: string;
  /** `denied`: refused outright; `asked`: held for the person's OK in the agent's own prompt. */
  readonly outcome: 'denied' | 'asked';
  readonly mode: 'block' | 'hold';
  /** `command`: a shell command; `file`: a file read or write; `mcp`: an MCP tool call. */
  readonly via: 'command' | 'file' | 'mcp';
  /** The command, `<Tool> <path>`, or the MCP call, as the hook saw it, secrets masked. */
  readonly subject: string;
  /** The guardrail's id (`rm-recursive`, or a synced rule's id). */
  readonly ruleId: string;
  /** What the rule says, in its own words (a synced rule's title). */
  readonly rule: string;
  /** The code `harbor allow-once` and `harbor dispute` take, when the hook gave one. */
  readonly code: string | null;
  /** The index in `messages` of the person's message whose turn it happened in, or null. */
  readonly messageIndex: number | null;
}

/**
 * One turn Harbor's turn check sent back to the agent (`hooks/_turn-check.mjs`): an armed rule
 * the turn broke anyway, from the same stop log as {@link ThreadBlock}, outcome `sent-back`.
 */
export interface ThreadSentBack {
  readonly at: string;
  readonly mode: 'block' | 'hold';
  readonly via: 'command' | 'file';
  /** The command, or `Edit <path>` / `Write <path>`, that broke it, secrets masked. */
  readonly subject: string;
  readonly ruleId: string;
  /** What the rule says, in its own words. */
  readonly rule: string;
  /** The index in `messages` of the person's message whose turn it was, or null. */
  readonly messageIndex: number | null;
}

/** One thread in full. The shape `harbor thread <id> --json` prints under `thread`. */
export interface ThreadDetail {
  readonly id: string;
  readonly vendor: string;
  /** 'transcript' when the agent's own chat file was read, 'snapshot' when only Harbor's kept prompts were. */
  readonly source: 'transcript' | 'snapshot';
  /** Oldest first. */
  readonly messages: readonly ThreadMessage[];
  /** Oldest first. */
  readonly events: readonly ThreadEvent[];
  /** True when older messages were left out, or a message was cut. */
  readonly truncated: boolean;
  /**
   * What Harbor learned from this session, oldest first. Null when Harbor could not be
   * asked: not signed in, the app not running or too old, or no answer in time.
   */
  readonly learned: readonly ThreadLearning[] | null;
  /**
   * True when `learned` is null only because Harbor did not answer within the grace:
   * ask again with `waitLearned` (`--wait-learned`) to get it. Absent otherwise.
   */
  readonly learnedLate?: true;
  /** What Harbor's guard stopped in this session, oldest first. */
  readonly blocked: readonly ThreadBlock[];
  /** The turns Harbor's turn check sent back, oldest first. */
  readonly sentBack: readonly ThreadSentBack[];
  /**
   * Messages other agent sessions sent into the chat (a teammate's report), oldest
   * first: never the person's words, so never in `messages`.
   */
  readonly peers: readonly ThreadPeerMessage[];
  /**
   * The files this session's own tool calls changed, in the order first touched, as the
   * agent named them (absolute, or from the session's folder). Null when no transcript
   * was read, so nobody can say.
   */
  readonly edited: readonly string[] | null;
  /**
   * The agent's own plan, its last to-do list (Claude Code's `TodoWrite`, Codex's
   * `update_plan`, Gemini CLI's `write_todos`), at most 12 steps. Null when the chat has
   * none, or no transcript was read. Absent from an older CLI.
   */
  readonly plan?: readonly ThreadPlanItem[] | null;
  /**
   * The tokens the chat used, per turn and in all, with a cost estimate where the model's
   * price is known. Null when no transcript was read or it carries no usage (Cursor,
   * whose transcripts record none, or an old file).
   */
  readonly usage: ThreadUsage | null;
  /**
   * The how-tos the agent saved in this session with Harbor's tool, oldest first. Null
   * when no transcript was read (Copilot, Gemini CLI, OpenCode or a snapshot), so nobody can say.
   */
  readonly howTos: readonly ThreadHowTo[] | null;
  /**
   * The subagents the chat's agent started with its `Agent` tool, oldest first: running,
   * done, failed or stopped, each with its steps and answer (`thread-subagents.ts`). Null
   * when no Claude Code transcript was read (Codex has none; other agents are not read).
   */
  readonly subagents: readonly ThreadSubagent[] | null;
  /**
   * Where the chat's latest work happens, when the agent moved it out of the folder the
   * chat started in: a worktree it added, or another work tree of the same repo it works
   * in by `cd` or by editing files there (`thread-working.ts`). Null when it works where
   * it started, or no transcript was read.
   */
  readonly workingIn: WorkingIn | null;
  /**
   * The pull requests this chat worked on, whatever folder or branch they came from: the
   * ones it opened, merged, checked or looked at with `gh pr`, the one it touched last
   * first (`thread-prs.ts`). Null when no Claude Code or Codex transcript was read.
   */
  readonly prs: readonly ThreadPr[] | null;
  /**
   * What the chat's agent left running in the background and has not heard back from: a
   * shell command or a watch (`thread-background.ts`), oldest first, only while the Claude
   * Code process that runs it is alive. Left out when there is none.
   */
  readonly background?: readonly ThreadBackgroundTask[];
}

/** A message another agent session sent into the chat, placed after the message before it. */
export interface ThreadPeerMessage extends PeerNote {
  /** When it arrived, ISO, or null when the source does not say. */
  readonly at: string | null;
  /** Index in `messages` of the message it came after; null before any, or when that one was left out. */
  readonly messageIndex: number | null;
}

export interface ThreadResult {
  readonly ok: true;
  readonly thread: ThreadDetail;
}

export interface ThreadOptions {
  /** The snapshot folder. Defaults to `handoffDir()`, read at call time. */
  readonly dir?: string;
  /** The recall log. Defaults to `recallOutcomesFile()`, read at call time. */
  readonly recallLog?: string;
  /** Claude Code's projects folder. Defaults to `transcriptRoots().claude`, read at call time. */
  readonly claudeProjects?: string;
  /** Codex's sessions folder. Defaults to `transcriptRoots().codex`, read at call time. */
  readonly codexSessions?: string;
  /** The guard's stop logs, oldest file first. Defaults to `guardStopsOldFile()` then `guardStopsFile()`. */
  readonly guardStops?: readonly string[];
  /** Where Harbor is, to ask what it learned. Without it (and without `learnings`), `learned` is null. */
  readonly endpoints?: Endpoints;
  /** Test seam: what Harbor learned from these sessions, or null when it cannot say. */
  readonly learnings?: (sessionIds: readonly string[], signal?: AbortSignal) => Promise<readonly SessionLearning[] | null>;
  /** Wait the full `THREAD_LEARNED_TIMEOUT_MS` for what Harbor learned, not only the grace (`--wait-learned`). */
  readonly waitLearned?: boolean;
  /** Test seam: the grace after the chat is read. Defaults to `THREAD_LEARNED_GRACE_MS`. */
  readonly learnedGraceMs?: number;
  /** Claude Code's global config and Codex's `auth.json`, for `usage.billing`. Default to `billingFiles()`, read at call time. */
  readonly billingFiles?: BillingFiles;
  /** The environment the sign-in is judged in. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Where Copilot, Gemini CLI and OpenCode keep their chats. Defaults to `agentStores()`, read at call time. */
  readonly agentStores?: AgentStores;
  /** Test seam: the time a subagent with no result is judged running against. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Claude Code's live sessions folder (`<claude dir>/sessions`), to tell whether background
   * work can still be running. Defaults to the one beside `claudeProjects`.
   */
  readonly claudeSessions?: string;
}

/** Where Copilot, Gemini CLI, OpenCode and Antigravity keep their chats, honouring the overrides the agents do. */
export function agentStores(env: NodeJS.ProcessEnv = process.env): AgentStores {
  const home = homedir();
  return {
    copilotSessions: copilotSessionsDir(env, home),
    geminiTmp: resolveGeminiPaths(home, env).tmpDir,
    opencodeDb: resolveOpenCodePaths(home, env).dbFile,
    antigravityHome: antigravityHome(home),
  };
}

const EVENT_KINDS: Readonly<Record<string, MemoryEvent['kind']>> = {
  delivered: 'start',
  'delivered-delta': 'update',
  'redelivered-after-compact': 'afterCompact',
};

/**
 * Text a person did not type, though Claude Code files it as a user line: slash
 * command echoes, their output, `!` shell runs, hook and system notes, and
 * background task notices.
 */
const INJECTED = /^<(command-|local-command|system-reminder|bash-|user-prompt-submit-hook|task-notification)/;

/** Claude Code's own note when the person stopped a turn. Not something they typed. */
const INTERRUPTED = /^\[Request interrupted by user/;


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** A session id that names one file and nothing else: no separators, no `..`, no leading `-`, not too long. */
export function validThreadId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= ID_MAX && !id.startsWith('-') && !/[/\\\0]/.test(id) && id !== '.' && id !== '..';
}

/** The hooks' file-name form of a value (`safeName` in `hooks/_handoff.mjs`). */
function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
}

/**
 * A person's typed words from one user line's text, or null when it is not theirs.
 * Another session's message on the line goes to `peers`, never into the words, and
 * every harness note (`thread-injected.ts`) is taken off.
 */
function typedText(text: string, peers?: PeerNote[]): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const split = splitInjected(trimmed);
  peers?.push(...split.peers);
  const clean = split.typed.trim();
  if (clean === '' || INJECTED.test(clean) || INTERRUPTED.test(clean)) return null;
  return clean;
}

/**
 * What the person typed on one Claude Code user line, or null for a tool result, a note,
 * an echo or another session's message (which goes to `peers`).
 */
function userText(row: Record<string, unknown>, peers?: PeerNote[]): string | null {
  if (row['isMeta'] === true || row['isCompactSummary'] === true || row['isVisibleInTranscriptOnly'] === true) return null;
  const message = row['message'];
  if (!isRecord(message)) return null;
  const content = message['content'];
  if (typeof content === 'string') return typedText(content, peers);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    // A tool's answer goes back to the agent on a user line: it is never the person's.
    if (block['type'] === 'tool_result') return null;
    if (block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = typedText(block['text'], peers);
    if (text !== null) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/**
 * A message the person sent while Claude Code was working (typed mid-turn, or the
 * desktop app's "Send now" on stdin), as a user line, or null for any other row.
 *
 * Claude Code folds such a message into the turn that is running and writes it as an
 * attachment row, not a user line (2.1.337: `{type:"attachment",attachment:{type:
 * "queued_command",prompt,source_uuid,...},uuid,timestamp}`, `prompt` a string or content
 * blocks). Only the person's: Claude Code's own test of a human turn is an `origin` that
 * is absent or of kind `human` (its `nR`), and a row it marks `isMeta` (an intent carried
 * forward) or with a `commandMode` other than `prompt` (a `task-notification`, a
 * background task finishing) is not typed.
 */
export function steeredRow(row: Record<string, unknown>): Record<string, unknown> | null {
  if (row['type'] !== 'attachment') return null;
  const attachment = row['attachment'];
  if (!isRecord(attachment) || attachment['type'] !== 'queued_command' || attachment['isMeta'] === true) return null;
  const mode = attachment['commandMode'];
  if (mode !== undefined && mode !== 'prompt') return null;
  const origin = attachment['origin'];
  if (origin !== undefined && origin !== null && !(isRecord(origin) && origin['kind'] === 'human')) return null;
  const prompt = attachment['prompt'];
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) return null;
  return { type: 'user', timestamp: row['timestamp'] ?? attachment['timestamp'], message: { role: 'user', content: prompt } };
}

/**
 * The words Harbor's desktop app sends with images and no words of yours (its
 * `imagesOnlyText`): an agent needs some words beside an image. They are not
 * yours, so the message shows its images alone. Shown, they read as words you
 * wrote, and the page, which sent none, drew the message a second time.
 */
export const IMAGES_ONLY = /^Look at the (?:attached image|\d+ attached images)\.$/;

/** The images the person put on one Claude Code user line; none on a tool result, a note or an echo. */
function userImages(row: Record<string, unknown>): ImageSource[] {
  if (row['isMeta'] === true || row['isCompactSummary'] === true || row['isVisibleInTranscriptOnly'] === true) return [];
  const message = row['message'];
  const content = isRecord(message) ? message['content'] : null;
  if (!Array.isArray(content)) return [];
  if (content.some((block) => isRecord(block) && block['type'] === 'tool_result')) return [];
  return claudeImageSources(content);
}

/** The agent's words on one Claude Code assistant line: its text blocks, never tool calls or thinking. */
function agentText(row: Record<string, unknown>): string | null {
  const message = row['message'];
  if (!isRecord(message)) return null;
  // Claude Code's own stand-in reply ("No response requested."), not the model's.
  if (message['model'] === '<synthetic>') return null;
  const content = message['content'];
  if (typeof content === 'string') return content.trim() === '' ? null : content.trim();
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = block['text'].trim();
    if (text !== '') parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** The tool calls on one Claude Code assistant line, in order, as the page draws them. */
function agentSteps(row: Record<string, unknown>): { name: string; detail: string }[] {
  const message = row['message'];
  const content = isRecord(message) ? message['content'] : null;
  if (!Array.isArray(content)) return [];
  const steps: { name: string; detail: string }[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'tool_use' || typeof block['name'] !== 'string') continue;
    steps.push({ name: block['name'], detail: stepDetail(block['input']) });
  }
  return steps;
}

/**
 * The chat in a Claude Code transcript's lines, oldest first: what the person
 * typed and what the agent said back, one agent message per turn (the text
 * between two prompts, joined), with the tools it called placed in its words
 * (`steps`; a turn of tools and no words shows none). Tool results, thinking,
 * slash commands, system and hook notes, and subagents' lines are left out. A line
 * that is not JSON is skipped. At most {@link THREAD_MESSAGES_MAX} messages,
 * the newest, each at most {@link THREAD_TEXT_MAX} characters.
 */
export async function chatFromLines(
  source: AsyncIterable<string> | Iterable<string>,
): Promise<{ messages: ThreadMessage[]; truncated: boolean; peers: ThreadPeerMessage[] }> {
  const chat = chatBuilder();
  const peers: ThreadPeerMessage[] = [];
  /** The person's last message and whether it was sent while the agent worked. */
  let lastSaid: { text: string; images: string; steered: boolean } | null = null;
  for await (const line of source) {
    // Cheap first: most lines are tool traffic and progress rows.
    if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"queued_command"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed['isSidechain'] === true) continue;
    // A message sent while the agent worked is the person's, at its own time.
    const steered = steeredRow(parsed);
    const row = steered ?? parsed;
    const role = row['type'] === 'user' ? 'user' : row['type'] === 'assistant' ? 'agent' : null;
    if (role === null) continue;
    const said: PeerNote[] = [];
    const text = role === 'user' ? userText(row, said) : agentText(row);
    const at = isoOrNull(row['timestamp']);
    if (said.length > 0) {
      // Placed after the last message so far, and the agent's next words start a new
      // message: the reply to it is not folded into the reply before it.
      const after = chat.mark();
      for (const note of said) peers.push({ ...note, at, messageIndex: after });
    }
    const images = role === 'user' ? userImages(row) : [];
    // The tools it used go in after the words on the same line, as Claude Code wrote them.
    if (role === 'agent') {
      if (text !== null) chat.add('agent', text, at);
      for (const step of agentSteps(row)) chat.step(step.name, step.detail);
      continue;
    }
    // A message of images alone is still the person's.
    if (text === null && images.length === 0) continue;
    if (role === 'user') {
      const imageKey = images.map(imageRef).join(',');
      // One message written both ways (folded in, then a line of its own) is shown once.
      const repeat =
        lastSaid !== null &&
        lastSaid.text === (text ?? '') &&
        lastSaid.images === imageKey &&
        (lastSaid.steered || steered !== null) &&
        chat.lastAgentText() === null;
      lastSaid = { text: text ?? '', images: imageKey, steered: steered !== null };
      if (repeat) continue;
    }
    chat.add(role, text ?? '', isoOrNull(row['timestamp']), await describeImages(images), steered !== null);
  }
  const read = chat.done();
  const placedPeers = peers.slice(-THREAD_MESSAGES_MAX).map((peer) => ({ ...peer, messageIndex: peer.messageIndex === null ? null : read.indexOf(peer.messageIndex) }));
  return { messages: read.messages, truncated: read.truncated, peers: placedPeers };
}

/** A chat being read, oldest first, held to the same limits whatever agent wrote it. */
interface ChatBuilder {
  /**
   * One more piece of the chat. The agent's pieces in a row join into one message: one
   * turn. `images` are the person's, on their own message.
   */
  add(role: ThreadMessage['role'], text: string, at: string | null, images?: readonly ThreadImage[], steered?: boolean): void;
  /**
   * A tool the agent called, placed after its words so far in this turn. One called before
   * the turn's first words waits for them and goes in at their head; a turn that ends with
   * no words at all shows none.
   */
  step(name: string, detail: string): void;
  /**
   * Where the chat stands: the last message's place counted from the very first one
   * (null when there is none yet), and the agent's next piece starts a message of its own.
   */
  mark(): number | null;
  /** The last message's text when the agent said it, else null. */
  lastAgentText(): string | null;
  /** The chat, and where a `mark` landed in it once the oldest were left out (null: left out). */
  done(): { messages: ThreadMessage[]; truncated: boolean; indexOf(mark: number): number | null };
}

/** What marks the head of an agent reply that was cut. */
const CUT_MARK = '…';

/**
 * An agent reply over {@link THREAD_TEXT_MAX} characters, cut at its head: a reply ends
 * on its answer, so the end is what is kept. Its tools move with the words they sat in;
 * the ones that came in the part cut away go with it.
 */
function keepEnd(message: { text: string; steps?: ThreadStep[] }): void {
  const cut = message.text.length - (THREAD_TEXT_MAX - CUT_MARK.length);
  message.text = CUT_MARK + message.text.slice(cut);
  if (message.steps === undefined) return;
  const kept = message.steps.filter((step) => step.offset >= cut).map((step) => ({ ...step, offset: step.offset - cut + CUT_MARK.length }));
  if (kept.length > 0) message.steps = kept;
  else delete message.steps;
}

/**
 * Collects a chat at most {@link THREAD_MESSAGES_MAX} messages long, the newest, each
 * at most {@link THREAD_TEXT_MAX} characters, and says when something was left out.
 */
function chatBuilder(): ChatBuilder {
  let messages: { role: ThreadMessage['role']; text: string; at: string | null; images?: readonly ThreadImage[]; steered?: true; steps?: ThreadStep[] }[] = [];
  let truncated = false;
  /** Tools the agent called in this turn before it said anything. */
  let waiting: { name: string; detail: string }[] = [];
  /** How many messages were dropped off the front, so a mark still finds its message. */
  let dropped = 0;
  let turnBroken = false;
  const keepLast = (count: number): void => {
    if (messages.length <= count) return;
    dropped += messages.length - count;
    messages = messages.slice(-count);
    truncated = true;
  };
  return {
    add(role, said, at, images = [], steered = false) {
      const text = role === 'user' && images.length > 0 && IMAGES_ONLY.test(said.trim()) ? '' : said;
      const last = messages[messages.length - 1];
      const joins = role === 'agent' && last?.role === 'agent' && !turnBroken;
      turnBroken = false;
      if (joins && last !== undefined) {
        // One turn's text arrives a block per line, between its tool calls: one message.
        last.text = `${last.text}\n\n${text}`;
      } else {
        const early = role === 'agent' ? waiting.slice(0, THREAD_STEPS_MAX).map((step) => ({ ...step, offset: 0 })) : [];
        messages.push({ role, text, at, ...(images.length > 0 ? { images } : {}), ...(steered ? { steered: true as const } : {}), ...(early.length > 0 ? { steps: early } : {}) });
      }
      waiting = [];
      const current = messages[messages.length - 1];
      if (current !== undefined && current.text.length > THREAD_TEXT_MAX) {
        if (current.role === 'agent') keepEnd(current);
        else current.text = current.text.slice(0, THREAD_TEXT_MAX);
        truncated = true;
      }
      // Keep memory bounded on a long transcript: drop the oldest in batches.
      if (messages.length > THREAD_MESSAGES_MAX * 2) keepLast(THREAD_MESSAGES_MAX);
    },
    step(name, detail) {
      const last = messages[messages.length - 1];
      if (last?.role !== 'agent' || turnBroken) {
        if (waiting.length < THREAD_STEPS_MAX) waiting.push({ name, detail });
        return;
      }
      last.steps ??= [];
      if (last.steps.length < THREAD_STEPS_MAX) last.steps.push({ name, detail, offset: last.text.length });
    },
    mark() {
      turnBroken = true;
      return messages.length === 0 ? null : dropped + messages.length - 1;
    },
    lastAgentText() {
      const last = messages[messages.length - 1];
      return last?.role === 'agent' ? last.text : null;
    },
    done() {
      keepLast(THREAD_MESSAGES_MAX);
      const at = dropped;
      return { messages, truncated, indexOf: (mark) => (mark < at ? null : mark - at) };
    },
  };
}

/**
 * A whole block Codex or Harbor put on a user line, never typed: Codex's environment_context,
 * user_instructions, heartbeat (an automation's run) and turn_aborted blocks, Harbor's
 * prior_knowledge and your_preferences, and the like. Named here without their brackets,
 * because a bracketed snake_case name in the source reads as a Harbor wrapper to the
 * fencing test, and these are Codex's own. A text that is one tag pair
 * from its first character to its last is taken as one of these.
 */
const CODEX_BLOCK = /^<([A-Za-z][\w-]*)\b[^>]*>[\s\S]*<\/\1>$/;

/** Codex files the repo's AGENTS.md as a user line that starts this way. */
const CODEX_AGENTS_MD = /^# AGENTS\.md instructions for /;

/** The tags Codex puts around a pasted image: `<image name=[Image #1]>` and `</image>`. */
const CODEX_IMAGE_TAG = /^<\/?image\b[^>]*>$/;

/** Context blocks that can ride along inside a typed prompt, to be taken off it. */
const CODEX_INLINE_BLOCK =
  /<(environment_context|user_instructions|prior_knowledge|knowledge_graph|your_preferences|new_rules|replaced_rules|live_now|handoff_waiting|left_off|system-reminder)\b[^>]*>[\s\S]*?<\/\1>/g;

/** What the person typed on one Codex user message, or null when it is all context Codex or Harbor added. */
function codexUserText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part['type'] !== 'input_text' || typeof part['text'] !== 'string') continue;
    const trimmed = part['text'].trim();
    if (trimmed === '' || CODEX_BLOCK.test(trimmed) || CODEX_AGENTS_MD.test(trimmed) || CODEX_IMAGE_TAG.test(trimmed)) continue;
    const clean = trimmed.replace(CODEX_INLINE_BLOCK, '').trim();
    if (clean !== '') parts.push(clean);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** The agent's words on one Codex assistant message: its output text, never reasoning or tool calls. */
function codexAgentText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part['type'] !== 'output_text' || typeof part['text'] !== 'string') continue;
    const text = part['text'].trim();
    if (text !== '') parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** Why a Codex turn failed, from its end-of-turn row or an error row, or null when it did not. */
function codexFailure(event: Record<string, unknown>): string | null {
  const error = event['type'] === 'task_complete' ? event['error'] : event['type'] === 'error' ? event : null;
  if (error === null || error === undefined) return null;
  if (typeof error === 'string') return error.trim() === '' ? null : error.trim();
  if (!isRecord(error)) return null;
  return typeof error['message'] === 'string' && error['message'].trim() !== '' ? error['message'].trim() : 'no reason given';
}

/**
 * The chat in a Codex rollout's lines, oldest first: what the person typed and
 * what Codex said back, one agent message per turn, held to the same limits as
 * {@link chatFromLines}. Codex's and Harbor's instructions (developer lines),
 * the context blocks Codex files as user lines, reasoning, tool calls and
 * results are left out, and so is a stopped turn's notice, as for Claude Code.
 * A turn that failed (`task_complete` with an `error`) says why as the agent's
 * words, `Codex could not answer: <reason>`, since nothing else would show it.
 * Reads both the wrapped form (`{ type: 'response_item', payload }`) and older
 * rollouts' bare items. A line that is not JSON is skipped.
 */
export async function chatFromCodexLines(source: AsyncIterable<string> | Iterable<string>): Promise<{ messages: ThreadMessage[]; truncated: boolean }> {
  const chat = chatBuilder();
  for await (const line of source) {
    // Cheap first: most lines are tool calls, reasoning and token counts.
    if (!line.includes('"message"') && !line.includes('"error"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const at = isoOrNull(row['timestamp']);
    const payload = row['payload'];
    if (row['type'] === 'event_msg' && isRecord(payload)) {
      const failure = codexFailure(payload);
      if (failure === null) continue;
      const note = `Codex could not answer: ${failure}`;
      // Some versions say it twice, as an error row and on the turn's end.
      if (!chat.lastAgentText()?.endsWith(note)) chat.add('agent', note, at);
      continue;
    }
    const item = row['type'] === 'response_item' && isRecord(payload) ? payload : row;
    if (item['type'] !== 'message') continue;
    if (item['role'] === 'user') {
      const text = codexUserText(item['content']);
      const images = Array.isArray(item['content']) ? codexImageSources(item['content']) : [];
      if (text !== null || images.length > 0) chat.add('user', text ?? '', at, await describeImages(images));
    } else if (item['role'] === 'assistant') {
      const text = codexAgentText(item['content']);
      if (text !== null) chat.add('agent', text, at);
    }
  }
  const { messages, truncated } = chat.done();
  return { messages, truncated };
}

/** Files one session names at most: the newest past it are left out. */
export const THREAD_EDITED_MAX = 5_000;

/** Claude Code's tools that change one file, and the input field that names it. */
const CLAUDE_FILE_TOOLS: Readonly<Record<string, string>> = {
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
};

/** The header lines of a Codex `apply_patch` that name a file: added, updated, deleted or moved to. */
const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

/** A list of paths that keeps the first place of each and stops at {@link THREAD_EDITED_MAX}. */
function pathList(): { add(path: unknown): void; done(): string[] } {
  const seen = new Set<string>();
  return {
    add(path) {
      if (typeof path !== 'string') return;
      const trimmed = path.trim();
      if (trimmed === '' || seen.size >= THREAD_EDITED_MAX) return;
      seen.add(trimmed);
    },
    done: () => [...seen],
  };
}

/**
 * The files a Claude Code session changed, from its own `Edit`, `MultiEdit`, `Write` and
 * `NotebookEdit` calls, its subagents' included: their work is this chat's work too. A
 * call that failed still counts, since git shows whether anything changed. A line that is
 * not JSON is skipped.
 */
export async function editedFromLines(source: AsyncIterable<string> | Iterable<string>, work?: WorkTracker, prs?: PrTracker): Promise<string[]> {
  const paths = pathList();
  for await (const line of source) {
    // A tool's result is read only for a pull request's URL, for the pull requests pass.
    const printed = prs !== undefined && line.includes('"tool_result"') && line.includes('/pull/');
    if (!line.includes('"tool_use"') && !printed) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    if (printed && row['type'] === 'user') {
      claudeResults(row, prs);
      continue;
    }
    if (row['type'] !== 'assistant') continue;
    const message = row['message'];
    const content = isRecord(message) ? message['content'] : null;
    if (!Array.isArray(content)) continue;
    prs?.start(row['cwd']);
    // Where the work happens is read off the main chat's calls only: a subagent's row
    // carries the chat's folder too, but its errands are not where the chat works.
    const tracked = work !== undefined && row['isSidechain'] !== true ? work : null;
    tracked?.start(row['cwd']);
    tracked?.ranIn(row['cwd'], row['timestamp']);
    for (const block of content) {
      if (!isRecord(block) || block['type'] !== 'tool_use') continue;
      const field = CLAUDE_FILE_TOOLS[String(block['name'])];
      const input = block['input'];
      if (field !== undefined && isRecord(input)) {
        paths.add(input[field]);
        tracked?.file(input[field], row['timestamp']);
      } else if (block['name'] === 'Bash' && isRecord(input)) {
        tracked?.command(input['command'], row['timestamp'], row['cwd']);
        prs?.command(input['command'], row['timestamp'], row['cwd'], block['id']);
      }
    }
  }
  return paths.done();
}

/** The text of a Claude Code tool result: a string, or its text blocks. */
function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter((block): block is Record<string, unknown> => isRecord(block) && typeof block['text'] === 'string').map((block) => String(block['text']));
  return texts.length === 0 ? null : texts.join('\n');
}

/** A Claude Code user row's tool results, handed to the pull requests pass. */
function claudeResults(row: Record<string, unknown>, prs: PrTracker): void {
  const message = row['message'];
  const content = isRecord(message) ? message['content'] : null;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'tool_result') continue;
    prs.result(block['tool_use_id'], resultText(block['content']), row['timestamp']);
  }
}

/** Every string inside a value, however deep: a tool's arguments nest the patch in JSON. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const each of value) stringsIn(each, out);
  else if (isRecord(value)) for (const each of Object.values(value)) stringsIn(each, out);
  return out;
}

/**
 * The files a Codex session changed: the headers of each `apply_patch` it sent (as its
 * own tool, or through the shell), and the paths of each patch Codex says it applied.
 * Paths stay as Codex wrote them, often from the session's folder. Reads both the wrapped
 * and the bare rollout form. A line that is not JSON is skipped.
 */
export async function editedFromCodexLines(source: AsyncIterable<string> | Iterable<string>, work?: WorkTracker, prs?: PrTracker): Promise<string[]> {
  const paths = pathList();
  for await (const line of source) {
    const patchy = line.includes('*** Begin Patch') || line.includes('"patch_apply_');
    const shelly =
      (work !== undefined || prs !== undefined) && (line.includes('"session_meta"') || line.includes('"function_call"') || line.includes('"local_shell_call"'));
    const printed = prs !== undefined && line.includes('"function_call_output"') && line.includes('/pull/');
    if (!patchy && !shelly && !printed) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const payload = isRecord(row['payload']) ? row['payload'] : row;
    const kind = payload['type'];
    if (printed && kind === 'function_call_output') {
      prs?.result(payload['call_id'], codexOutputText(payload['output']), row['timestamp']);
      continue;
    }
    if (work !== undefined || prs !== undefined) codexWorkSigns(row, payload, work, prs);
    if (!patchy) continue;
    if (typeof kind === 'string' && kind.startsWith('patch_apply_') && isRecord(payload['changes'])) {
      for (const path of Object.keys(payload['changes'])) {
        paths.add(path);
        work?.file(path, row['timestamp']);
      }
      continue;
    }
    if (kind !== 'function_call' && kind !== 'custom_tool_call' && kind !== 'local_shell_call') continue;
    for (const raw of stringsIn(payload)) {
      let texts = [raw];
      if (raw.trimStart().startsWith('{')) {
        try {
          texts = stringsIn(JSON.parse(raw));
        } catch {
          // Not JSON after all: read it as it is.
        }
      }
      for (const text of texts) {
        if (!text.includes('*** Begin Patch')) continue;
        for (const match of text.matchAll(PATCH_FILE)) paths.add(match[1]);
      }
    }
  }
  return paths.done();
}

/** A Codex shell call's command as one line: a string, or an argv (`bash -lc "<script>"` gives the script). */
function codexCommand(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || !value.every((each) => typeof each === 'string')) return null;
  const argv = value as string[];
  const flag = argv.indexOf('-lc') >= 0 ? argv.indexOf('-lc') : argv.indexOf('-c');
  const script = flag >= 0 ? argv[flag + 1] : undefined;
  return script ?? argv.join(' ');
}

/** What a Codex call printed: a string, or the JSON form `{"output": "..."}` some versions write. */
function codexOutputText(output: unknown): string | null {
  if (isRecord(output) && typeof output['content'] === 'string') return output['content'];
  if (typeof output !== 'string') return null;
  if (!output.trimStart().startsWith('{')) return output;
  try {
    const parsed: unknown = JSON.parse(output);
    return isRecord(parsed) && typeof parsed['output'] === 'string' ? parsed['output'] : output;
  } catch {
    return output;
  }
}

/** Where a Codex row says the work happens: the session's folder, a shell call's `workdir` and command. */
function codexWorkSigns(row: Record<string, unknown>, payload: Record<string, unknown>, work: WorkTracker | undefined, prs: PrTracker | undefined): void {
  const at = row['timestamp'];
  if (row['type'] === 'session_meta' || payload['type'] === 'session_meta') {
    work?.start(payload['cwd']);
    prs?.start(payload['cwd']);
    return;
  }
  let command: unknown = null;
  let workdir: unknown = null;
  if (payload['type'] === 'function_call' && typeof payload['arguments'] === 'string') {
    let args: unknown;
    try {
      args = JSON.parse(payload['arguments']);
    } catch {
      return;
    }
    if (!isRecord(args)) return;
    command = codexCommand(args['cmd'] ?? args['command']);
    workdir = args['workdir'];
  } else if (payload['type'] === 'local_shell_call' && isRecord(payload['action'])) {
    command = codexCommand(payload['action']['command']);
    workdir = payload['action']['working_directory'];
  } else {
    return;
  }
  work?.ranIn(workdir, at);
  work?.command(command, at, workdir);
  prs?.command(command, at, workdir, payload['call_id']);
}

/** One Claude Code assistant line's usage, or null when it carries none (or Claude Code made the reply up). */
function claudeUsageEntry(message: Record<string, unknown>): UsageEntry | null {
  const usage = message['usage'];
  if (!isRecord(usage) || message['model'] === '<synthetic>') return null;
  const creation = usage['cache_creation'];
  return {
    model: stringOrNull(message['model']),
    input: tokenCount(usage['input_tokens']),
    output: tokenCount(usage['output_tokens']),
    cacheRead: tokenCount(usage['cache_read_input_tokens']),
    cacheWrite: tokenCount(usage['cache_creation_input_tokens']),
    cacheWrite1h: isRecord(creation) ? tokenCount(creation['ephemeral_1h_input_tokens']) : 0,
  };
}

/**
 * The tokens a Claude Code chat used, from `message.usage` on its assistant lines. Claude
 * Code writes one reply over several lines, each with the reply's usage, so a reply counts
 * once (by `message.id`). The person's typed prompts open turns. `subagents` are the
 * chat's subagents' own transcripts: their work is this chat's cost too, placed in the
 * turn by time. `context` is the main chat's last reply's whole prompt against its model's
 * window (`model-context.ts`); a subagent's prompts live in its own context and are left
 * out. Null when no line carries usage. A line that is not JSON is skipped. `agents`, when
 * given, is shown every row this pass parses (`files` names each of `subagents`), so the
 * chat's subagents are read without a pass of their own.
 */
export async function usageFromLines(
  source: AsyncIterable<string> | Iterable<string>,
  subagents: readonly (AsyncIterable<string> | Iterable<string>)[] = [],
  agents?: { tally: SubagentTally; files: readonly string[] }
): Promise<ThreadUsage | null> {
  const tally = usageTally(THREAD_MESSAGES_MAX);
  // Set inside `read`: typed by a cast so the compiler does not keep it narrowed to null.
  let last = null as { used: number; model: string | null } | null;
  let largestPrompt = 0;
  const read = async (lines: AsyncIterable<string> | Iterable<string>, main: boolean, file: string | null): Promise<void> => {
    let first = true;
    for await (const line of lines) {
      const hasUsage = line.includes('"usage"');
      // A subagent file's first line is the prompt it was sent: `agents` matches a call by it.
      const wanted = hasUsage || (main && line.includes('"user"')) || (first && file !== null);
      first = false;
      if (!wanted) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(row)) continue;
      // The subagents ride on this pass: it already parses every line they are read from.
      if (agents !== undefined) {
        if (main) agents.tally.main(row);
        else if (file !== null) agents.tally.sub(file, row);
      }
      if (main && row['type'] === 'user' && row['isSidechain'] !== true) {
        if (userText(row) !== null) tally.prompt(isoOrNull(row['timestamp']));
        continue;
      }
      const message = row['message'];
      if (row['type'] !== 'assistant' || !isRecord(message)) continue;
      const entry = claudeUsageEntry(message);
      if (entry === null) continue;
      const key = stringOrNull(message['id']);
      if (main) tally.add(key, entry);
      else tally.add(key, entry, isoOrNull(row['timestamp']));
      if (main && row['isSidechain'] !== true) {
        const prompt = entry.input + entry.cacheRead + entry.cacheWrite;
        if (prompt > 0) {
          last = { used: prompt, model: entry.model };
          largestPrompt = Math.max(largestPrompt, prompt);
        }
      }
    }
  };
  await read(source, true, null);
  for (const [index, lines] of subagents.entries()) await read(lines, false, agents?.files[index] ?? null);
  if (last !== null) tally.context({ used: last.used, window: claudeContextWindow(last.model, largestPrompt), model: last.model });
  return tally.done();
}

/** Codex's running token count: `input_tokens` holds the cached and cache-written input too. */
interface CodexCount {
  readonly input: number;
  readonly cached: number;
  readonly written: number;
  readonly output: number;
}

function codexCount(value: unknown): CodexCount | null {
  if (!isRecord(value)) return null;
  return {
    input: tokenCount(value['input_tokens']),
    cached: tokenCount(value['cached_input_tokens']),
    written: tokenCount(value['cache_write_input_tokens']),
    output: tokenCount(value['output_tokens']),
  };
}

/**
 * The tokens a Codex chat used, from its `token_count` events. Each carries the session's
 * running total; a turn gets what the total grew by during it, so the chat's total is the
 * last count (a count that went down, as after a restart, is taken as a fresh start). The
 * model is the one the turn's `turn_context` names. The person's typed prompts open turns.
 * `context` is the last count's `last_token_usage.total_tokens` (the last call's input,
 * cached included, plus its output) against the event's own `model_context_window`.
 * `limits` are the newest `rate_limits` windows; a window or a plan type there makes
 * `billing` `subscription` (`agent-billing.ts`), else it is left null for `runThread`.
 * Null when there is no count. A line that is not JSON is skipped.
 */
export async function usageFromCodexLines(source: AsyncIterable<string> | Iterable<string>): Promise<ThreadUsage | null> {
  const tally = usageTally(THREAD_MESSAGES_MAX);
  let model: string | null = null;
  let last: CodexCount = { input: 0, cached: 0, written: 0, output: 0 };
  let onPlan = false;
  // The newest windows: Codex's own limit's first, any other limit's when it has none.
  let mainLimits: readonly PlanLimit[] | null = null;
  let otherLimits: readonly PlanLimit[] | null = null;
  for await (const line of source) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"message"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const payload = isRecord(row['payload']) ? row['payload'] : row;
    if (row['type'] === 'turn_context') {
      model = stringOrNull(payload['model']) ?? model;
      continue;
    }
    if (payload['type'] === 'message' && payload['role'] === 'user') {
      if (codexUserText(payload['content']) !== null) tally.prompt(isoOrNull(row['timestamp']));
      continue;
    }
    if (payload['type'] !== 'token_count') continue;
    const rates = codexRateLimits(payload['rate_limits'], isoOrNull(row['timestamp']));
    if (rates !== null) {
      onPlan ||= rates.onPlan;
      if (rates.limits.length > 0) {
        if (rates.main) mainLimits = rates.limits;
        else otherLimits = rates.limits;
      }
    }
    if (!isRecord(payload['info'])) continue;
    const info = payload['info'];
    const lastCall = info['last_token_usage'];
    if (isRecord(lastCall)) {
      const used = tokenCount(lastCall['total_tokens']) || tokenCount(lastCall['input_tokens']) + tokenCount(lastCall['output_tokens']);
      const window = tokenCount(info['model_context_window']);
      if (used > 0) tally.context({ used, window: window > 0 ? window : null, model });
    }
    const now = codexCount(info['total_token_usage']);
    if (now === null) continue;
    const restarted = now.input < last.input || now.cached < last.cached || now.written < last.written || now.output < last.output;
    const from = restarted ? { input: 0, cached: 0, written: 0, output: 0 } : last;
    last = now;
    const cacheRead = now.cached - from.cached;
    const cacheWrite = now.written - from.written;
    const grown = { input: now.input - from.input, output: now.output - from.output };
    if (grown.input === 0 && grown.output === 0 && cacheRead === 0 && cacheWrite === 0) continue;
    tally.add(null, {
      model,
      input: Math.max(0, grown.input - cacheRead - cacheWrite),
      output: grown.output,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
    });
  }
  const usage = tally.done();
  if (usage === null) return null;
  return { ...usage, billing: onPlan ? 'subscription' : null, limits: mainLimits ?? otherLimits };
}

/** The `.jsonl` files of a Claude Code chat's subagents, kept in `<folder>/<id>/subagents/`. */
async function claudeSubagentFiles(transcript: string, id: string): Promise<string[]> {
  const dir = join(dirname(transcript), id, 'subagents');
  try {
    return (await readdir(dir))
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** The session's memory events in the recall log, oldest first. Rows that are not JSON are skipped. */
export function eventsFromLog(text: string, id: string): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || !line.includes(id)) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row['sessionId'] !== id) continue;
    const kind = typeof row['outcome'] === 'string' ? EVENT_KINDS[row['outcome']] : undefined;
    const at = isoOrNull(row['at']);
    if (kind === undefined || at === null) continue;
    events.push({ kind, at });
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

const STOP_OUTCOMES: readonly string[] = ['denied', 'asked'];
const STOP_MODES: readonly string[] = ['block', 'hold'];
const STOP_VIAS: readonly string[] = ['command', 'file', 'mcp'];

/**
 * The session's stops in the guard's stop logs (`noteGuardStop` in `hooks/_guardrail.mjs`),
 * oldest first, at most {@link THREAD_BLOCKED_MAX}, the newest. Rows that are not JSON, or
 * not this session's, are skipped. `messageIndex` is filled in later, by {@link placeInChat}.
 */
export function blocksFromLog(text: string, id: string): ThreadBlock[] {
  const blocks: ThreadBlock[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || !line.includes(id)) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row['sessionId'] !== id) continue;
    const at = isoOrNull(row['at']);
    const { outcome, mode, via } = row;
    if (at === null || typeof outcome !== 'string' || !STOP_OUTCOMES.includes(outcome)) continue;
    if (typeof mode !== 'string' || !STOP_MODES.includes(mode)) continue;
    blocks.push({
      at,
      outcome: outcome as ThreadBlock['outcome'],
      mode: mode as ThreadBlock['mode'],
      via: typeof via === 'string' && STOP_VIAS.includes(via) ? (via as ThreadBlock['via']) : 'command',
      subject: typeof row['subject'] === 'string' ? row['subject'] : '',
      ruleId: typeof row['ruleId'] === 'string' ? row['ruleId'] : '',
      rule: typeof row['rule'] === 'string' ? row['rule'] : '',
      code: stringOrNull(row['code']),
      messageIndex: null,
    });
  }
  return blocks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-THREAD_BLOCKED_MAX);
}

/**
 * The session's sent-back rows in the guard's stop logs, oldest first, at most
 * {@link THREAD_BLOCKED_MAX}. `messageIndex` is filled in by the caller.
 */
export function sentBackFromLog(text: string, id: string): ThreadSentBack[] {
  const found: ThreadSentBack[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('sent-back') || !line.includes(id)) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row['sessionId'] !== id || row['outcome'] !== 'sent-back') continue;
    const at = isoOrNull(row['at']);
    const { mode, via } = row;
    if (at === null || typeof mode !== 'string' || !STOP_MODES.includes(mode)) continue;
    found.push({
      at,
      mode: mode as ThreadSentBack['mode'],
      via: via === 'file' ? 'file' : 'command',
      subject: typeof row['subject'] === 'string' ? row['subject'] : '',
      ruleId: typeof row['ruleId'] === 'string' ? row['ruleId'] : '',
      rule: typeof row['rule'] === 'string' ? row['rule'] : '',
      messageIndex: null,
    });
  }
  return found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-THREAD_BLOCKED_MAX);
}

/** Whitespace folded and case dropped, so the hook's cleaned words find the transcript's. */
function folded(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The index in `messages` of the person's `turn`-th message (0 for the first), or null when there are fewer. */
export function nthUserMessage(messages: readonly ThreadMessage[], turn: number): number | null {
  let seen = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'user') continue;
    seen += 1;
    if (seen === turn) return index;
  }
  return null;
}

/** The index of the person's last message said at or before `at`, or null. */
export function turnAt(messages: readonly ThreadMessage[], at: string): number | null {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && message.at !== null && Date.parse(message.at) <= time) return index;
  }
  return null;
}

/**
 * The person's message a learning came from: the last one before it was captured
 * that holds the words it was read from, else the last one before it at all.
 */
function learningTurn(messages: readonly ThreadMessage[], learning: SessionLearning): number | null {
  const byTime = turnAt(messages, learning.createdAt);
  if (learning.said === null) return byTime;
  // The hook sends at most 1200 characters, cleaned; the head is enough to recognise them.
  const words = folded(learning.said).slice(0, 80);
  if (words === '') return byTime;
  const time = Date.parse(learning.createdAt);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== 'user') continue;
    if (message.at !== null && Number.isFinite(time) && Date.parse(message.at) > time) continue;
    if (folded(message.text).includes(words)) return index;
  }
  return byTime;
}

/** Each learning and stop with the index of the message whose turn it belongs to. */
export function placeInChat(
  messages: readonly ThreadMessage[],
  learned: readonly SessionLearning[] | null,
  blocked: readonly ThreadBlock[]
): { learned: ThreadLearning[] | null; blocked: ThreadBlock[] } {
  return {
    learned: learned === null ? null : learned.map((learning) => ({ ...learning, messageIndex: learningTurn(messages, learning) })),
    blocked: blocked.map((block) => ({ ...block, messageIndex: turnAt(messages, block.at) })),
  };
}

/** What Harbor says it learned from the session, or null when it cannot be asked. Never throws. */
async function askLearned(id: string, options: ThreadOptions, signal: AbortSignal): Promise<readonly SessionLearning[] | null> {
  try {
    if (options.learnings !== undefined) return await options.learnings([id], signal);
    if (options.endpoints === undefined) return null;
    const session = await signedInSession(options.endpoints);
    return await listSessionLearnings(session, [id], THREAD_LEARNED_TIMEOUT_MS, signal);
  } catch {
    // Not signed in, the app not running, an app from before this question, or slow:
    // the chat is still worth showing.
    return null;
  }
}

/**
 * The learnings if they come within `graceMs`, else `late` (the request is
 * dropped, so the process can end).
 */
async function learnedWithin(
  learning: Promise<readonly SessionLearning[] | null>,
  graceMs: number,
  stop: AbortController
): Promise<{ learned: readonly SessionLearning[] | null; late: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), graceMs);
  });
  const first = await Promise.race([learning, late]);
  clearTimeout(timer);
  if (first !== 'late') return { learned: first, late: false };
  stop.abort();
  return { learned: null, late: true };
}

/** The session's stops, and the turns sent back, in every stop log there is. */
async function readBlocks(id: string, options: ThreadOptions): Promise<{ blocked: ThreadBlock[]; sentBack: ThreadSentBack[] }> {
  const files = options.guardStops ?? [guardStopsOldFile(), guardStopsFile()];
  const texts = await Promise.all(files.map(readText));
  const text = texts.filter((each): each is string => each !== null).join('\n');
  return { blocked: blocksFromLog(text, id), sentBack: sentBackFromLog(text, id) };
}

/** What `runThread` reads from a handoff snapshot. */
export interface ThreadSnapshot {
  readonly vendor: string;
  readonly at: string | null;
  readonly transcriptPath: string | null;
  readonly prompts: readonly { at: string; text: string }[];
  readonly reply: string | null;
}

function snapshotOf(value: unknown, id: string): ThreadSnapshot | null {
  if (!isRecord(value) || value['sessionId'] !== id) return null;
  const vendor = stringOrNull(value['vendor']);
  if (vendor === null) return null;
  const prompts: { at: string; text: string }[] = [];
  if (Array.isArray(value['prompts'])) {
    for (const item of value['prompts']) {
      if (isRecord(item) && typeof item['at'] === 'string' && typeof item['text'] === 'string') {
        prompts.push({ at: item['at'], text: item['text'] });
      }
    }
  }
  return {
    vendor,
    at: isoOrNull(value['at']),
    transcriptPath: stringOrNull(value['transcriptPath']),
    prompts,
    reply: stringOrNull(value['lastReply']),
  };
}

/** The newest snapshot the hooks kept for this session, whatever the agent, or null. */
async function readSnapshot(dir: string, id: string): Promise<ThreadSnapshot | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const suffix = `-${safeName(id)}.json`;
  let best: ThreadSnapshot | null = null;
  for (const name of names) {
    if (!name.startsWith('snap-') || !name.endsWith(suffix)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    const snapshot = snapshotOf(parsed, id);
    if (snapshot === null) continue;
    if (best === null || Date.parse(snapshot.at ?? '') > Date.parse(best.at ?? '')) best = snapshot;
  }
  return best;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * The session's Claude Code transcript: the path the hook kept when it names
 * this session's file, else `<projects>/<folder>/<id>.jsonl` in any project
 * folder. Null when there is none.
 */
async function findClaudeTranscript(projects: string, id: string, kept: string | null): Promise<string | null> {
  const fileName = `${id}.jsonl`;
  if (kept !== null && basename(kept) === fileName && (await isFile(kept))) return kept;
  let folders: string[];
  try {
    folders = await readdir(projects);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const candidate = join(projects, folder, fileName);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

/** The names in a folder that are all digits (Codex's year, month and day folders), highest first. */
async function numberedFolders(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => /^\d+$/.test(name)).sort((a, b) => Number(b) - Number(a));
  } catch {
    return [];
  }
}

/** The rollout for this session in one folder, or null. */
async function rolloutIn(dir: string, id: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const name = names.find((candidate) => isRolloutOf(candidate, id));
  return name === undefined ? null : join(dir, name);
}

/** Codex names a session's file `rollout-<when>-<session id>.jsonl`. */
function isRolloutOf(name: string, id: string): boolean {
  return name.startsWith('rollout-') && name.endsWith(`-${id}.jsonl`);
}

/**
 * The session's Codex rollout: the path the hook kept when it names this
 * session's file, else `<sessions>/YYYY/MM/DD/rollout-*-<id>.jsonl`, looked for
 * in the newest day folders first (a chat opened from the Threads page is most
 * likely recent), else in `archived_sessions` beside it, where Codex moves an
 * archived chat. Only those three folder levels are listed. Null when there is none.
 */
async function findCodexTranscript(sessions: string, id: string, kept: string | null): Promise<string | null> {
  if (kept !== null && isRolloutOf(basename(kept), id) && (await isFile(kept))) return kept;
  for (const year of await numberedFolders(sessions)) {
    for (const month of await numberedFolders(join(sessions, year))) {
      for (const day of await numberedFolders(join(sessions, year, month))) {
        const found = await rolloutIn(join(sessions, year, month, day), id);
        if (found !== null && (await isFile(found))) return found;
      }
    }
  }
  const archived = await rolloutIn(join(dirname(sessions), 'archived_sessions'), id);
  return archived !== null && (await isFile(archived)) ? archived : null;
}

/** A prompt's words for matching: its first line, spaces folded, at most 40 characters. */
function promptKey(text: string): string {
  const first = text.trim().split('\n')[0] ?? '';
  return first.replace(/\s+/g, ' ').trim().slice(0, 40);
}

/**
 * A chat whose own record has no times (Antigravity's replay carries none), with the
 * person's messages stamped by the times Harbor's hooks kept for the same words, newest
 * first. Unstamped, Harbor's lines in the chat (the rules it sent, what it learned) had no
 * message to follow and all fell to the foot, under every new answer.
 */
export function stampedFromSnapshot(messages: readonly ThreadMessage[], snapshot: ThreadSnapshot | null): ThreadMessage[] {
  if (snapshot === null || snapshot.prompts.length === 0) return [...messages];
  const kept = [...snapshot.prompts];
  const out = [...messages];
  for (let index = out.length - 1; index >= 0 && kept.length > 0; index -= 1) {
    const message = out[index];
    if (message === undefined || message.role !== 'user' || message.at !== null) continue;
    const key = promptKey(message.text);
    let found = -1;
    for (let at = kept.length - 1; at >= 0 && found === -1 && key !== ''; at -= 1) {
      if (promptKey(kept[at]?.text ?? '') === key) found = at;
    }
    if (found === -1) continue;
    out[index] = { ...message, at: isoOrNull(kept[found]?.at) };
    // Older prompts only from here: the words of one message never stamp an earlier one.
    kept.splice(found);
  }
  return out;
}

/** The snapshot's prompts and last reply as a chat. The reply's time is the snapshot's when it came after the last prompt. */
export function chatFromSnapshot(snapshot: ThreadSnapshot): ThreadMessage[] {
  const messages: ThreadMessage[] = snapshot.prompts.map((p) => ({ role: 'user', text: p.text, at: isoOrNull(p.at) }));
  if (snapshot.reply !== null) {
    const lastPrompt = Date.parse(snapshot.prompts[snapshot.prompts.length - 1]?.at ?? '');
    const at = snapshot.at !== null && (!Number.isFinite(lastPrompt) || Date.parse(snapshot.at) > lastPrompt) ? snapshot.at : null;
    messages.push({ role: 'agent', text: snapshot.reply, at });
  }
  return messages;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** A thread's snapshot, agent and transcript. Throws {@link ConsoleUsageError} for a bad id or a thread not here. */
async function locateThread(
  id: string,
  options: ThreadOptions
): Promise<{ snapshot: ThreadSnapshot | null; vendor: string; transcript: string | null; record: AgentRecord | null }> {
  if (!validThreadId(id)) {
    throw new ConsoleUsageError('That is not a thread id: give the session id harbor threads lists.');
  }
  const snapshot = await readSnapshot(options.dir ?? handoffDir(), id);
  const kept = snapshot?.transcriptPath ?? null;
  // With no snapshot (a chat started from the app before any hook ran), the file
  // that carries the id says whose session it is: Claude Code's first, then Codex's,
  // then Copilot's, Gemini CLI's and OpenCode's own records.
  let vendor = snapshot?.vendor ?? null;
  let transcript: string | null = null;
  let record: AgentRecord | null = null;
  if (vendor === null || vendor === 'claude') {
    transcript = await findClaudeTranscript(options.claudeProjects ?? transcriptRoots().claude, id, kept);
    if (transcript !== null) vendor = 'claude';
  }
  if (transcript === null && (vendor === null || vendor === 'codex')) {
    transcript = await findCodexTranscript(options.codexSessions ?? transcriptRoots().codex, id, kept);
    if (transcript !== null) vendor = 'codex';
  }
  if (transcript === null) {
    const stores = options.agentStores ?? agentStores(options.env);
    for (const each of AGENT_STORE_VENDORS) {
      if (vendor !== null && vendor !== each) continue;
      record = await findAgentRecord(each, id, kept, stores).catch(() => null);
      if (record !== null) {
        vendor = each;
        break;
      }
    }
  }
  if (snapshot === null && transcript === null && record === null) {
    throw new ConsoleUsageError(`No thread ${id} on this machine. Run harbor threads to see the ones there are.`);
  }
  return { snapshot, vendor: vendor ?? 'claude', transcript, record };
}

/**
 * The agent's own transcript of a thread on this machine, and whose it is, or null when only
 * a snapshot (or an agent record that is not a JSONL file) holds it. For the turn check
 * (`harbor check --turn`), which reads the tool calls of the last turn.
 */
export async function threadTranscript(id: string, options: ThreadOptions = {}): Promise<{ vendor: string; transcript: string } | null> {
  try {
    const { vendor, transcript } = await locateThread(id, options);
    return transcript === null ? null : { vendor, transcript };
  } catch {
    return null;
  }
}

/** An agent record's chat, held to the same limits as a transcript's, its images described. */
async function chatFromAgentThread(read: AgentThread): Promise<{ messages: ThreadMessage[]; truncated: boolean }> {
  const chat = chatBuilder();
  for (const entry of read.entries) chat.add(entry.role, entry.text, entry.at, await describeImages(entry.images));
  const { messages, truncated } = chat.done();
  return { messages, truncated };
}

/** The images Harbor's desktop app named on the person's prompts in a snapshot, by message, in order. */
function snapshotImageSources(snapshot: ThreadSnapshot): ImageSource[][] {
  return snapshot.prompts.map((prompt) => splitAttachedImages(prompt.text).paths.map((path): ImageSource => ({ kind: 'path', path })));
}

/**
 * A snapshot's chat with each `Image attached at <path>` line the desktop app added to a
 * prompt (for an agent that takes an image only as a path) shown as that image instead.
 */
async function snapshotChat(snapshot: ThreadSnapshot): Promise<ThreadMessage[]> {
  const messages = chatFromSnapshot(snapshot);
  const sources = snapshotImageSources(snapshot);
  return Promise.all(
    messages.map(async (message, index) => {
      const images = message.role === 'user' ? (sources[index] ?? []) : [];
      if (images.length === 0) return message;
      return { ...message, text: splitAttachedImages(message.text).text, images: await describeImages(images) };
    })
  );
}

/**
 * Where one image the person put in a chat is, by its ref: only an image on one of the
 * person's own messages in this transcript (the ones the chat reader shows), else null.
 */
export async function imageSourceIn(
  source: AsyncIterable<string> | Iterable<string>,
  vendor: string,
  ref: string
): Promise<ImageSource | null> {
  for await (const line of source) {
    // Cheap first: only lines that carry an image.
    if (!line.includes('"image"') && !line.includes('"input_image"') && !line.includes('"local_image"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    let sources: ImageSource[] = [];
    if (vendor === 'codex') {
      const payload = row['payload'];
      const item = row['type'] === 'response_item' && isRecord(payload) ? payload : row;
      if (item['type'] === 'message' && item['role'] === 'user' && Array.isArray(item['content'])) sources = codexImageSources(item['content']);
    } else if (row['type'] === 'user' && row['isSidechain'] !== true) {
      sources = userImages(row);
    } else if (row['isSidechain'] !== true) {
      // An image in a message sent while the agent worked.
      const steered = steeredRow(row);
      if (steered !== null) sources = userImages(steered);
    }
    const found = sources.find((each) => imageRef(each) === ref);
    if (found !== undefined) return found;
  }
  return null;
}

/** What `harbor thread <id> --image <ref> --json` prints. */
export interface ThreadImageResult {
  readonly ok: true;
  readonly image: ThreadImageData;
}

/**
 * One image's bytes, by the ref `harbor thread <id> --json` gave it: read from the
 * thread's own transcript again and checked (a PNG, JPEG, GIF or WebP, at most 10 MB).
 * Throws {@link ConsoleUsageError} for a bad ref, an image not in this thread, or one
 * that cannot be shown, saying why.
 */
export async function runThreadImage(id: string, ref: string, options: ThreadOptions = {}): Promise<ThreadImageResult> {
  if (!validImageRef(ref)) throw new ConsoleUsageError('That is not an image ref: give one harbor thread <id> --json lists.');
  const { snapshot, vendor, transcript, record } = await locateThread(id, options);
  let found: ImageSource | null;
  if (transcript !== null) {
    try {
      found = await imageSourceIn(lines(transcript), vendor, ref);
    } catch {
      throw new ConsoleUsageError(`Thread ${id}'s transcript could not be read: ${transcript}`);
    }
  } else if (record !== null) {
    let read: AgentThread | null;
    try {
      read = await readAgentRecord(record, id);
    } catch {
      throw new ConsoleUsageError(`Thread ${id}'s chat could not be read: ${recordPlace(record)}`);
    }
    found = (read === null ? [] : personImages(read)).find((each) => imageRef(each) === ref) ?? null;
  } else if (snapshot !== null) {
    found = snapshotImageSources(snapshot).flat().find((each) => imageRef(each) === ref) ?? null;
  } else {
    throw new ConsoleUsageError(`Thread ${id} has no transcript on this computer, so its images cannot be read.`);
  }
  if (found === null) throw new ConsoleUsageError(`No image ${ref} in thread ${id}.`);
  try {
    return { ok: true, image: await readImage(found) };
  } catch (err) {
    throw new ConsoleUsageError(err instanceof Error ? err.message : String(err));
  }
}

/** How the agent signs in now, for a chat whose transcript does not say. Never throws. */
async function signInBilling(vendor: ThreadDetail['vendor'], options: ThreadOptions): Promise<ThreadBilling | null> {
  const env = options.env ?? process.env;
  const files = options.billingFiles ?? billingFiles(env);
  let billing: Promise<ThreadBilling | null>;
  if (vendor === 'codex') billing = codexBilling(files.codexAuth);
  else if (vendor === 'claude') billing = claudeBilling(files.claudeConfig, env);
  else if (vendor === 'gemini' && files.geminiSettings !== undefined) billing = geminiBilling(files.geminiSettings, env);
  // Copilot says it per call, and OpenCode's database does not say which sign-in a provider used.
  else return null;
  return billing.catch(() => null);
}

/** The chat, usage and billing in an agent record. Throws when its file cannot be read. */
async function agentRecordThread(
  record: AgentRecord,
  id: string,
  options: ThreadOptions
): Promise<{ messages: ThreadMessage[]; truncated: boolean; usage: ThreadUsage | null } | null> {
  const read = await readAgentRecord(record, id);
  if (read === null) return null;
  const chat = await chatFromAgentThread(read);
  let usage = read.usage;
  if (usage !== null && usage.billing === null) usage = { ...usage, billing: await signInBilling(record.vendor satisfies AgentStoreVendor, options) };
  return { ...chat, usage };
}

/** The background work the Claude Code chat `id` left running, when its process is alive. */
async function backgroundNow(transcript: string, id: string, options: ThreadOptions): Promise<ThreadBackgroundTask[]> {
  const sessions = options.claudeSessions ?? join(dirname(options.claudeProjects ?? transcriptRoots().claude), 'sessions');
  if (!(await liveClaudeSessions(sessions)).has(id)) return [];
  const tally = backgroundTally();
  for await (const line of lines(transcript)) tally.line(line);
  return tally.done(options.now?.() ?? Date.now());
}

/**
 * One thread in full. Throws {@link ConsoleUsageError} for an id that is not
 * one, or one with neither a snapshot nor a Claude Code or Codex transcript here.
 */
export async function runThread(id: string, options: ThreadOptions = {}): Promise<ThreadResult> {
  const { snapshot, vendor, transcript, record } = await locateThread(id, options);
  // Asked now, read while the transcript is: the one request this command makes.
  const stopAsking = new AbortController();
  const learning = askLearned(id, options, stopAsking.signal);
  const [logText, stops] = await Promise.all([readText(options.recallLog ?? recallOutcomesFile()), readBlocks(id, options)]);
  let events: ThreadEvent[] = logText === null ? [] : eventsFromLog(logText, id);

  let chat: { source: ThreadDetail['source']; messages: ThreadMessage[]; truncated: boolean } | null = null;
  let peerNotes: ThreadPeerMessage[] = [];
  let edited: string[] | null = null;
  let plan: ThreadPlanItem[] | null = null;
  let usage: ThreadUsage | null = null;
  let savedHowTos: FoundHowTo[] | null = null;
  let foundAgents: FoundSubagent[] | null = null;
  // Antigravity's subagents name the person's message (by count) their turn began at: its chat has no times.
  let agentTurns: ReadonlyMap<string, number | null> = new Map();
  let workingIn: WorkingIn | null = null;
  let background: ThreadBackgroundTask[] = [];
  let prs: ThreadPr[] | null = null;
  if (transcript !== null) {
    try {
      const read: { messages: ThreadMessage[]; truncated: boolean; peers?: ThreadPeerMessage[] } =
        vendor === 'codex' ? await chatFromCodexLines(lines(transcript)) : await chatFromLines(lines(transcript));
      chat = { source: 'transcript', messages: read.messages, truncated: read.truncated };
      peerNotes = read.peers ?? [];
      // A second pass: the chat reader skips tool traffic, and this reads only that.
      // The same pass sees where the agent works now (`thread-working.ts`).
      // And the pull requests it worked on (`thread-prs.ts`).
      const work = workTracker();
      const prTally = prTracker();
      const files = vendor === 'codex' ? editedFromCodexLines(lines(transcript), work, prTally) : editedFromLines(lines(transcript), work, prTally);
      edited = await files.catch(() => null);
      if (edited !== null) {
        workingIn = work.done();
        prs = prTally.done();
      }
      // A third pass for the tokens: they sit on the lines the chat reader drops.
      // Claude Code's subagents are read on this pass too: it parses the lines they are on.
      const agents: SubagentTally | null = vendor === 'codex' ? null : subagentTally();
      const tokens =
        agents === null
          ? usageFromCodexLines(lines(transcript))
          : claudeSubagentFiles(transcript, id).then((files) =>
              usageFromLines(
                lines(transcript),
                files.map((file) => lines(file)),
                { tally: agents, files }
              )
            );
      usage = await tokens.catch(() => null);
      if (agents !== null) foundAgents = agents.done(options.now?.() ?? Date.now());
      if (usage !== null && usage.billing === null) usage = { ...usage, billing: await signInBilling(vendor, options) };
      // A fourth for the how-tos it saved with Harbor's tool: those are tool traffic too.
      const howTos = vendor === 'codex' ? howTosFromCodexLines(lines(transcript)) : howTosFromLines(lines(transcript));
      savedHowTos = await howTos.catch(() => null);
      // And the agent's own plan, its last to-do list: tool traffic as well.
      plan = await planFromLines(lines(transcript)).catch(() => null);
      // A fifth for the compactions (`/compact`): the chat reader leaves those lines out too.
      if (vendor !== 'codex') {
        const compactions = await compactionsFromLines(lines(transcript)).catch(() => []);
        events = [...events, ...compactions].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        // A sixth for what it left running, read only while its Claude Code process lives:
        // a background task ends with that process, whatever the transcript last said.
        background = await backgroundNow(transcript, id, options).catch(() => []);
      }
    } catch {
      // Unreadable now (moved, or no permission): the snapshot still says something.
      if (snapshot === null) {
        stopAsking.abort();
        throw new ConsoleUsageError(`Thread ${id}'s transcript could not be read: ${transcript}`);
      }
    }
  }
  if (record !== null) {
    try {
      const read = await agentRecordThread(record, id, options);
      if (read !== null) {
        chat = { source: 'transcript', messages: stampedFromSnapshot(read.messages, snapshot), truncated: read.truncated };
        usage = read.usage;
      }
      // Gemini CLI's and Copilot's records are lines too; OpenCode's and Antigravity's databases are not read for it.
      if (record.vendor === 'copilot' || record.vendor === 'gemini') plan = await planFromLines(lines(record.path)).catch(() => null);
      // Antigravity's subagents, from its own folder (`antigravity-subagents.ts`).
      if (record.vendor === 'antigravity') {
        const agents = await antigravitySubagents(record.home, id, options.now?.() ?? Date.now()).catch(() => []);
        foundAgents = agents.map(({ turn: _turn, ...agent }) => agent);
        agentTurns = new Map(agents.map((agent) => [agent.id, agent.turn]));
      }
    } catch {
      // Unreadable now (moved, or no permission): the snapshot still says something.
      if (snapshot === null) {
        stopAsking.abort();
        throw new ConsoleUsageError(`Thread ${id}'s chat could not be read: ${recordPlace(record)}`);
      }
    }
  }
  chat ??= { source: 'snapshot', messages: snapshot === null ? [] : await snapshotChat(snapshot), truncated: false };
  // The chat is read: what Harbor learned gets a short grace, or the full wait when asked.
  const answer = options.waitLearned
    ? { learned: await learning, late: false }
    : await learnedWithin(learning, options.learnedGraceMs ?? THREAD_LEARNED_GRACE_MS, stopAsking);
  const placed = placeInChat(chat.messages, answer.learned, stops.blocked);
  const sentBack = stops.sentBack.map((each) => ({ ...each, messageIndex: turnAt(chat.messages, each.at) }));
  const howTos = savedHowTos === null ? null : savedHowTos.map((howTo) => ({ ...howTo, messageIndex: turnAt(chat.messages, howTo.at) }));
  const placedAt = (agent: FoundSubagent): number | null => {
    const turn = agentTurns.get(agent.id);
    if (turn !== undefined) return turn === null ? null : nthUserMessage(chat.messages, turn);
    return agent.startedAt === null ? null : turnAt(chat.messages, agent.startedAt);
  };
  const subagents = foundAgents === null ? null : foundAgents.map((agent) => ({ ...agent, messageIndex: placedAt(agent) }));
  return { ok: true, thread: { id, vendor, ...chat, events, learned: placed.learned, ...(answer.late ? { learnedLate: true as const } : {}), blocked: placed.blocked, sentBack, peers: peerNotes, edited, plan, usage, howTos, subagents, workingIn, prs, ...(background.length > 0 ? { background } : {}) } };
}

const EVENT_WORDS: Readonly<Record<ThreadEvent['kind'], string>> = {
  start: 'Harbor sent its rules and memories',
  update: 'Harbor sent what changed',
  afterCompact: 'Harbor sent them again after compaction',
  compacted: 'The chat was compacted',
};

function eventLine(event: ThreadEvent | undefined): string {
  if (event === undefined) return '';
  if (event.kind === 'compacted' && event.command !== null) return `  - The chat was compacted (${oneLine(event.command, 60)})`;
  return `  - ${EVENT_WORDS[event.kind]}`;
}

const LEARNED_WORDS: Readonly<Record<ThreadLearning['status'], string>> = {
  staged: 'waiting for review',
  live: 'live',
  dismissed: 'dismissed',
};

/** Harbor's notes on each person's message (by index), and those that fit no message (-1). */
function notesByTurn(thread: ThreadDetail): Map<number, string[]> {
  const notes = new Map<number, string[]>();
  const add = (index: number | null, line: string): void => {
    const key = index ?? -1;
    notes.set(key, [...(notes.get(key) ?? []), line]);
  };
  for (const learning of thread.learned ?? []) {
    add(learning.messageIndex, `  - Harbor learned: ${oneLine(learning.text, 90)} (${LEARNED_WORDS[learning.status]})`);
  }
  for (const howTo of thread.howTos ?? []) {
    add(howTo.messageIndex, `  - Harbor saved how-to: ${oneLine(howTo.title, 80)}${howTo.state === 'waiting' ? ' (waiting for review)' : ''}`);
  }
  for (const block of thread.blocked) {
    const verb = block.outcome === 'asked' ? 'held' : 'stopped';
    add(block.messageIndex, `  - Harbor ${verb} ${oneLine(block.subject, 60)}${block.rule ? `: ${oneLine(block.rule, 60)}` : ''}`);
  }
  return notes;
}

/**
 * A message's words for the terminal. A chat Harbor carried into the person's message (a fork or
 * an agent switch on the Threads page) is one short mark, never the carried text or its fence.
 * `--json` keeps the text whole: the Threads page folds the carried part into one line itself.
 */
function shownText(message: ThreadMessage): string {
  if (message.role !== 'user') return message.text;
  const { carried, rest } = splitCarried(message.text);
  if (carried === null) return message.text;
  return rest.trim() === '' ? '(an earlier chat, carried in by Harbor)' : `(carried an earlier chat) ${rest}`;
}

/** The thread as a terminal reads it: each message on one line, Harbor's events between them by time. */
export function renderThread(result: ThreadResult): string {
  const { thread } = result;
  const out: string[] = [];
  const notes = notesByTurn(thread);
  let next = 0;
  // Each event goes before the first message said after it.
  thread.messages.forEach((message, index) => {
    const at = message.at === null ? Number.NaN : Date.parse(message.at);
    while (next < thread.events.length && Date.parse(thread.events[next]?.at ?? '') <= at) {
      out.push(eventLine(thread.events[next]));
      next += 1;
    }
    const images = message.images?.length ?? 0;
    const imageMark = images === 0 ? '' : images === 1 ? '(1 image) ' : `(${images} images) `;
    out.push(`${message.role === 'user' ? 'You  ' : 'Agent'}  ${imageMark}${oneLine(shownText(message), 100)}`);
    out.push(...(notes.get(index) ?? []));
  });
  for (const event of thread.events.slice(next)) out.push(eventLine(event));
  out.push(...(notes.get(-1) ?? []));
  const from = thread.source === 'transcript' ? 'its transcript' : 'the prompts Harbor kept';
  const head = `Thread ${thread.id} (${thread.vendor}), from ${from}${thread.truncated ? ', some of it left out' : ''}.`;
  const context = thread.usage?.context ? contextLine(thread.usage.context) : null;
  const usage = thread.usage === null ? [] : ['', usageLine(thread.usage), ...(context === null ? [] : [context]), ...limitLines(thread.usage)];
  return [head, '', ...(out.length > 0 ? out : ['(nothing said yet)']), ...usage].join('\n');
}

/** "1.2M", "48K", "950": a token count as a person reads it. */
export function tokensLabel(count: number): string {
  if (count >= 999_500) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(count);
}

/** "Context: 84K of 200K tokens (42%)." Null when the window is not known. */
export function contextLine(context: ThreadContext): string | null {
  if (context.window === null) return null;
  const percent = Math.round((context.used / context.window) * 100);
  return `Context: ${tokensLabel(context.used)} of ${tokensLabel(context.window)} tokens (${percent}%).`;
}

/** "Used 1.2M tokens in (900K from cache), 48K out; about $3.40, estimate." */
export function usageLine(usage: ThreadUsage): string {
  const fromCache = usage.cacheRead + usage.cacheWrite;
  const input = usage.input + fromCache;
  const cache = fromCache > 0 ? ` (${tokensLabel(usage.cacheRead)} read from cache, ${tokensLabel(usage.cacheWrite)} written)` : '';
  return `Used ${tokensLabel(input)} tokens in${cache}, ${tokensLabel(usage.output)} out${costWords(usage)}.`;
}

/** What the tokens cost, never a list-price figure read as money spent on a plan. */
function costWords(usage: ThreadUsage): string {
  if (usage.billing === 'subscription') return '; on your plan, not billed per token';
  if (usage.estimatedCostUsd === null) return '; no price for this model here';
  const dollars = `about $${usage.estimatedCostUsd.toFixed(2)}`;
  return usage.billing === 'api' ? `; ${dollars}, estimate` : `; ${dollars} at API prices, estimate`;
}

/**
 * One line per plan limit the chat's newest count recorded, e.g. "5-hour limit: 42% used,
 * resets 2026-12-11 18:10 UTC." A window that has reset since says nothing now, so it is left out.
 */
export function limitLines(usage: ThreadUsage, now: number = Date.now()): string[] {
  const current = (usage.limits ?? []).filter((limit) => limit.resetsAt === null || Date.parse(limit.resetsAt) > now);
  return current.map((limit) => {
    const reset = limit.resetsAt === null ? '' : `, resets ${limit.resetsAt.slice(0, 16).replace('T', ' ')} UTC`;
    return `${limit.label}: ${Math.round(limit.usedPercent)}% used${reset}.`;
  });
}
