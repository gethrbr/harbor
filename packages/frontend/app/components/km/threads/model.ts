/**
 * Threads: every agent chat on this computer, with what Harbor did in it
 * (HARBOR_CODE_PLAN.md, step 1). The desktop app reads them with
 * `harbor threads --json`; a plain browser has no way to, so the page says
 * to open the app.
 */
import { AGENT_IDS, type AgentId } from "@/lib/api/knowledge-contract";

import { isChatOnlyAgent, type LogoId, logoName } from "../model";
import { chatTitle } from "./chat-title";
import { splitCarried } from "./forks";
import { harborWorktreeOf } from "./worktrees";

export interface ThreadPrompt {
  readonly at: string;
  readonly text: string;
}

/** How often Harbor sent rules in one thread, from its recall log. */
export interface ThreadDelivery {
  /** With the first prompt. */
  readonly start: number;
  /** As the work moved to new files. */
  readonly updates: number;
  /** Again after the agent compacted the chat. */
  readonly afterCompact: number;
  /** Prompts where nothing new was worth sending. */
  readonly nothingNew: number;
}

/** One thread, as `harbor threads --json` prints it. */
export interface AgentThread {
  readonly id: string;
  readonly vendor: string;
  readonly originUrl: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly cwd: string | null;
  /** The last thing that happened in it. */
  readonly at: string;
  /** The last few prompts Harbor kept, oldest first. */
  readonly prompts: readonly ThreadPrompt[];
  readonly reply: string | null;
  readonly delivery: ThreadDelivery;
  /**
   * The chat's title from the CLI (`hooks/_title.mjs`): its first substantive ask over every
   * session of it, cleaned. Absent from an older CLI: `threadTitle` then reads the prompts.
   */
  readonly title?: string;
  /** The chat's first few substantive asks, made plain: what an AI title is written from. Absent from an older CLI. */
  readonly asks?: readonly string[];
  /** How many tasks the agent left running in the background, while its process lives; absent when none. */
  readonly background?: number;
}

export type ThreadsReply =
  | { ok: true; threads: AgentThread[] }
  | { ok: false; error: string };

/** One message of a chat, as `harbor thread <id> --json` reads it. */
export interface ThreadMessage {
  readonly role: "user" | "agent";
  readonly text: string;
  readonly at: string | null;
  /** Which agent's chat it is from, in a chat that moved between agents (`switches.ts`). */
  readonly vendor?: string;
  /** The images the person put in it, in order; absent when none (or from an older app). */
  readonly images?: readonly ThreadImage[];
  /** The person sent it while the agent was working, and the agent took it into that turn. */
  readonly steered?: boolean;
  /** The tools the agent used in this reply, each placed in its words; absent when none. */
  readonly steps?: readonly ThreadStep[];
}

/** One tool call in an agent's reply. */
export interface ThreadStep {
  readonly name: string;
  /** The command, file, pattern or address it was given; empty when none. */
  readonly detail: string;
  /** Where in the message's text it came: how many characters were said before it. */
  readonly offset: number;
}

/** One image in a person's message: what it is, never its bytes (`threadImage` fetches those). */
export interface ThreadImage {
  /** The image's ref in its thread. */
  readonly ref: string;
  /** The session whose transcript holds it. */
  readonly threadId: string;
  readonly mediaType: string;
  /** Its size in bytes; null when its file is no longer on this computer. */
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
}

/** One image as a `data:` URL, or why it cannot be shown, in plain words. */
export type ThreadImageReply =
  | { ok: true; dataUrl: string }
  | { ok: false; error: string };

/**
 * Something that happened between a chat's messages, when it happened: Harbor
 * sending rules, or the agent compacting the chat (`compacted`).
 */
export interface ThreadEvent {
  readonly kind: "start" | "update" | "afterCompact" | "compacted";
  readonly at: string;
  /**
   * `compacted` only: the command as typed (`/compact keep the API notes`),
   * or null when the agent compacted on its own.
   */
  readonly command?: string | null;
  /** `compacted` only: what the agent said back; empty when nothing. */
  readonly said?: string;
  /**
   * `compacted` only: what the chat held then, the things a compaction drops and
   * Harbor sends back. Absent from an older CLI.
   */
  readonly kept?: CompactionKept;
}

/** One step of the agent's own plan (its to-do list). */
export interface ThreadPlanItem {
  readonly text: string;
  readonly done: boolean;
}

/** What a chat held when it was compacted: its plan then, how many files it changed and asks it had. */
export interface CompactionKept {
  readonly plan: readonly ThreadPlanItem[] | null;
  readonly files: number;
  readonly asks: number;
}

/** The whole chat of one thread, with Harbor's events at their times. */
export interface ThreadDetail {
  readonly id: string;
  readonly vendor: string;
  /** "transcript": the agent's own chat file was read; "snapshot": only Harbor's kept prompts. */
  readonly source: "transcript" | "snapshot";
  readonly messages: readonly ThreadMessage[];
  readonly events: readonly ThreadEvent[];
  /** Older messages were left out. */
  readonly truncated: boolean;
  /**
   * What Harbor learned from this chat, oldest first. Null when Harbor could
   * not be asked (not signed in, app not running); absent from an older CLI.
   */
  readonly learned?: readonly ThreadLearning[] | null;
  /**
   * `learned` is null only because Harbor did not answer before the chat was
   * read: a second read with `waitLearned` fills it in (chat-prefetch.ts).
   */
  readonly learnedLate?: true;
  /** What Harbor's guard stopped in this chat, oldest first. Absent from an older CLI. */
  readonly blocked?: readonly ThreadBlock[];
  /** The turns Harbor's turn check sent back, oldest first. Absent from an older CLI. */
  readonly sentBack?: readonly ThreadSentBack[];
  /** Messages other agent sessions sent into the chat, oldest first. Absent from an older CLI. */
  readonly peers?: readonly ThreadPeerMessage[];
  /**
   * The files this chat's own tool calls changed (Edit, Write, apply_patch), as the agent
   * named them: absolute, or from the chat's folder. Null when no transcript was read;
   * absent from an older CLI.
   */
  readonly edited?: readonly string[] | null;
  /**
   * The agent's own plan, its last to-do list (Claude Code's TodoWrite, Codex's
   * update_plan). Null when it kept none; absent from an older CLI.
   */
  readonly plan?: readonly ThreadPlanItem[] | null;
  /**
   * The tokens this chat used, with a cost estimate where the model's price is
   * known. Null when no transcript was read or it says nothing; absent from an
   * older CLI.
   */
  readonly usage?: ThreadUsage | null;
  /**
   * The how-tos the agent saved in this chat with Harbor's tool, oldest
   * first. Null when no transcript was read; absent from an older CLI.
   */
  readonly howTos?: readonly ThreadHowTo[] | null;
  /**
   * The subagents the chat's agent started (Claude Code's Agent tool), oldest
   * first. Null when no Claude Code transcript was read; absent from an older CLI.
   */
  readonly subagents?: readonly ThreadSubagent[] | null;
  /**
   * Where the chat's latest work happens, when the agent moved it out of the
   * folder the chat started in: a worktree or a second clone of the same repo
   * (`cli/src/commands/thread-working.ts`). Null when it works where it
   * started; absent from an older CLI.
   */
  readonly workingIn?: ThreadWorkingIn | null;
  /**
   * The pull requests this chat worked on, whatever folder or branch they came
   * from, the one it touched last first (`cli/src/commands/thread-prs.ts`).
   * Null when no transcript was read; absent from an older CLI.
   */
  readonly prs?: readonly ThreadPr[] | null;
  /**
   * What the agent left running in the background and has not heard back from, while
   * its process lives (`cli/src/commands/thread-background.ts`); absent when none.
   */
  readonly background?: readonly ThreadBackgroundTask[];
}

/** Work an agent left running in the background: a shell command or a watch. */
export interface ThreadBackgroundTask {
  readonly id: string;
  readonly tool: "Bash" | "Monitor";
  /** What it runs or watches, on one short line. */
  readonly what: string;
  /** When it started, ISO, or null when the transcript does not say. */
  readonly since: string | null;
}

/** What a chat did to a pull request, in `gh pr`'s words. */
export type ThreadPrAction =
  | "opened"
  | "viewed"
  | "checked"
  | "merged"
  | "readied"
  | "edited"
  | "commented"
  | "reviewed"
  | "closed"
  | "reopened";

/** A pull request a chat worked on (`cli/src/commands/thread-prs.ts`). */
export interface ThreadPr {
  /** `owner/name` on GitHub. */
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  /** When the chat first and last touched it, ISO. */
  readonly firstAt: string;
  readonly lastAt: string;
  readonly did: readonly ThreadPrAction[];
}

/** The folder a chat works in now, when it is not the one it started in. */
export interface ThreadWorkingIn {
  /** The work tree's top folder. */
  readonly cwd: string;
  /** The branch checked out there; absent when detached or unread. */
  readonly branch?: string;
  /** When the work moved there, ISO. */
  readonly since: string;
  /** How the move was seen: a worktree the agent added, a `cd`, an edit, the agent's own folder. */
  readonly how: "worktree" | "cd" | "edit" | "cwd";
  /** "worktree": it shares the starting folder's git dir; "clone": its own checkout of the same origin. */
  readonly kind: "worktree" | "clone";
  /** The folder is gone (a worktree the agent removed): the folder tools stay in the one it started in. */
  readonly gone?: true;
}

/** One tool call a subagent made: its tool and what it touched. */
export interface ThreadSubagentStep {
  readonly name: string;
  /** The command, file, pattern or address, on one short line; empty when none. */
  readonly detail: string;
}

/** Where a subagent stands. */
export type ThreadSubagentStatus = "running" | "done" | "failed" | "stopped";

/** A subagent the chat's agent started (`cli/src/commands/thread-subagents.ts`). */
export interface ThreadSubagent {
  /** The Agent call's tool-use id: stable while it runs and after. */
  readonly id: string;
  readonly agentId: string | null;
  /** What it was sent to do, in the agent's own few words. */
  readonly description: string;
  /** Its kind: "Explore", "general-purpose". */
  readonly type: string;
  /** A teammate's name; null otherwise. */
  readonly name: string | null;
  /** It ran on in the background. */
  readonly background: boolean;
  readonly status: ThreadSubagentStatus;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  /** How long it took; null while it runs. */
  readonly durationMs: number | null;
  /** How many tool calls it made. */
  readonly steps: number;
  /** Its newest tool call; null before any. */
  readonly lastStep: ThreadSubagentStep | null;
  /** Its newest tool calls, oldest first. */
  readonly recentSteps: readonly ThreadSubagentStep[];
  /** What it answered (for a failed one, why); null before any. */
  readonly answer: string | null;
  /** Index in `messages` of the person's message whose turn started it, or null. */
  readonly messageIndex: number | null;
}

/** How often an open chat is read again while one of its subagents runs. */
export const SUBAGENT_POLL_MS = 3_000;

/** Whether a chat as read has a subagent still working. */
export function hasRunningSubagent(detail: ThreadDetail | undefined): boolean {
  return (detail?.subagents ?? []).some((agent) => agent.status === "running");
}

/**
 * How often an open chat is read again while work it left in the background runs, so
 * its line goes once the work ends: a watch can run half an hour, so slower than a subagent.
 */
export const BACKGROUND_POLL_MS = 10_000;

/** How soon an open chat is read again for the work still running in it; false when none is. */
export function chatPollMs(detail: ThreadDetail | undefined): number | false {
  if (hasRunningSubagent(detail)) return SUBAGENT_POLL_MS;
  return (detail?.background?.length ?? 0) > 0 ? BACKGROUND_POLL_MS : false;
}

/**
 * A chat read again under the same key, keeping what Harbor learned from the
 * read before when Harbor was too slow to say it this time (`learnedLate`):
 * the late answer is asked once per key (`useLateLearnings`), so a re-read
 * must not drop it. Not when older messages were cut off the front and the
 * count moved, since the learnings point at messages by index.
 */
export function keepLearned(
  before: ThreadDetail | undefined,
  fresh: ThreadDetail,
): ThreadDetail {
  if (!fresh.learnedLate || !before?.learned || before.id !== fresh.id) {
    return fresh;
  }
  if (fresh.truncated && before.messages.length !== fresh.messages.length) {
    return fresh;
  }
  return { ...fresh, learned: before.learned, learnedLate: undefined };
}

/** Token counts. `input` is the input not read from or written to the cache. */
export interface UsageTokens {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** What one turn of a chat used. */
export interface ThreadUsageTurn extends UsageTokens {
  readonly at: string | null;
  readonly model: string | null;
  /** US dollars at list prices, an estimate; null when the model has no price. */
  readonly estimatedCostUsd: number | null;
}

/** What a whole chat used, as `harbor thread <id> --json` reads it. */
export interface ThreadUsage extends UsageTokens {
  readonly models: readonly string[];
  /** US dollars at list prices, an estimate; null when a model has no price. */
  readonly estimatedCostUsd: number | null;
  /** The date of the price table behind the estimate. */
  readonly pricesAsOf: string;
  readonly turns: readonly ThreadUsageTurn[];
  /** How full the context was at the chat's last model call; null or absent while unknown. */
  readonly context?: ThreadContext | null;
  /**
   * How the tokens were paid for: on the person's plan (Claude Max or Pro, a
   * ChatGPT plan), where `estimatedCostUsd` is only an API list-price
   * equivalent and never money spent, or per token on an API key. Null or
   * absent when it cannot be told (`cli/src/agent-billing.ts`).
   */
  readonly billing?: ThreadBilling | null;
  /** The plan's usage-limit windows as the chat's newest count left them; null or absent while unknown. */
  readonly limits?: readonly PlanLimit[] | null;
}

/** How a chat's tokens were paid for. */
export type ThreadBilling = "subscription" | "api";

/** One usage-limit window of the person's plan, e.g. Codex's 5-hour and weekly limits. */
export interface PlanLimit {
  /** The window in words: "5-hour limit", "Weekly limit". */
  readonly label: string;
  /** Percent of the window's allowance used. Can pass 100. */
  readonly usedPercent: number;
  readonly windowMinutes: number | null;
  /** When the window resets, ISO; null when the agent does not say. */
  readonly resetsAt: string | null;
}

/**
 * A run that ended because its agent ran out of its plan's usage: the agent,
 * when the limit resets, and the window that ran out ("5-hour limit"), each
 * when known. The chat can then move to the next agent (`limit-relay.ts`).
 */
export interface RunLimit {
  readonly vendor: string;
  /** The added account that ran out (`agent-accounts.ts`); absent for the default one. */
  readonly account?: string;
  readonly resetsAt?: string;
  readonly label?: string;
}

/** Past this percent of a plan limit, its row turns to the warning colour. */
export const LIMIT_WARN_PERCENT = 80;

/**
 * The person's plan for one agent as its newest run on this computer reported
 * it (the desktop app's `agent-plan.ts`): how it signs in, and its 5-hour and
 * weekly limits. Claude Code only today; its transcripts carry neither.
 */
export interface AgentPlanUsage {
  readonly vendor: string;
  /** The added account it is for; absent for the default account. */
  readonly account?: string;
  readonly billing: ThreadBilling | null;
  readonly limits: readonly PlanLimit[];
  /** When it was reported (ISO). */
  readonly at: string;
}

/**
 * A chat's usage with the agent's live plan laid over it: the sign-in the
 * newest run reported, and its limits where the chat itself recorded none.
 * The chat's own reading wins where it has one (Codex records its limits).
 */
export function withLivePlan(
  usage: ThreadUsage,
  plan: AgentPlanUsage | null,
): ThreadUsage {
  if (!plan) return usage;
  const billing = plan.billing ?? usage.billing ?? null;
  const ownLimits = usage.limits ?? [];
  const limits =
    ownLimits.length > 0 || billing !== "subscription"
      ? usage.limits
      : plan.limits;
  return { ...usage, billing, limits };
}

/**
 * The limits that still say something now: a window whose reset time has
 * passed has started over, so its old figure is left out.
 */
export function currentLimits(
  usage: Pick<ThreadUsage, "limits">,
  now: number = Date.now(),
): readonly PlanLimit[] {
  return (usage.limits ?? []).filter(
    (limit) => limit.resetsAt === null || Date.parse(limit.resetsAt) > now,
  );
}

/**
 * "42% used, resets 6:10 PM" within a day, "18% used, resets Mon" further
 * out, "42% used" when the reset time is not known.
 */
export function limitValue(limit: PlanLimit, now: number = Date.now()): string {
  const used = `${Math.round(limit.usedPercent)}% used`;
  if (limit.resetsAt === null) return used;
  const at = new Date(limit.resetsAt);
  const soon = at.getTime() - now < 24 * 60 * 60 * 1000;
  const when = soon
    ? at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : at.toLocaleDateString("en-US", { weekday: "short" });
  return `${used}, resets ${when}`;
}

/** "Claude plan", "ChatGPT plan": the plan a vendor's agent runs on. */
export function planName(vendor: string): string {
  if (vendor === "claude") return "Claude plan";
  if (vendor === "codex") return "ChatGPT plan";
  return "plan";
}

/**
 * The context at a chat's last model call: what the agent carries into its
 * next one. Not a sum over the chat (`cli/src/commands/thread-usage.ts`).
 */
export interface ThreadContext {
  /** Tokens in the context at that call. */
  readonly used: number;
  /** The model's context window in tokens; null when it is not known. */
  readonly window: number | null;
  readonly model: string | null;
}

/** Past this share of the window the meter turns to the warning colour. */
export const CONTEXT_WARN_SHARE = 0.8;

/** The share of the window in use, 0 to 1, or null when the window is not known. */
export function contextShare(
  context: ThreadContext | null | undefined,
): number | null {
  if (!context || context.window === null || context.window <= 0) return null;
  return Math.min(1, Math.max(0, context.used / context.window));
}

/** "84K of 200K (42%)", or null when the window is not known. */
export function contextLabel(
  context: ThreadContext | null | undefined,
): string | null {
  const share = contextShare(context);
  if (share === null || !context || context.window === null) return null;
  return `${tokensLabel(context.used)} of ${tokensLabel(context.window)} (${Math.round(share * 100)}%)`;
}

/** "1.2M", "48K", "950": a token count as a person reads it. */
export function tokensLabel(count: number): string {
  const short = (value: number, unit: string): string =>
    `${value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "")}${unit}`;
  if (count >= 999_500) return short(count / 1_000_000, "M");
  if (count >= 1_000) return short(count / 1_000, "K");
  return String(count);
}

/**
 * "368M in (360M cached), 1.5M out": everything the model read and wrote,
 * with how much of the input was read back from the cache (the model reads
 * the whole chat again on every call, so most of a long chat's input is that).
 */
export function usageTokensLabel(usage: UsageTokens): string {
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  const cached =
    usage.cacheRead > 0 ? ` (${tokensLabel(usage.cacheRead)} cached)` : "";
  return `${tokensLabel(input)} in${cached}, ${tokensLabel(usage.output)} out`;
}

/**
 * "about $3.40", "under $0.01", or null with no price. Always an estimate:
 * the row says so in its tooltip (`costNote`).
 */
export function costLabel(usd: number | null): string | null {
  if (usd === null) return null;
  if (usd > 0 && usd < 0.01) return "under $0.01";
  return `about $${usd.toFixed(2)}`;
}

/** What the cost row's tooltip says: why it is only an estimate. */
export function costNote(pricesAsOf: string): string {
  return `An estimate at list prices as of ${pricesAsOf}. A subscription is not billed per token.`;
}

/**
 * Where a learning stands: "staged" waits for review or its trial,
 * "live" is given to agents, "dismissed" was undone, dismissed or archived.
 */
export type ThreadLearningStatus = "staged" | "live" | "dismissed";

/** Something Harbor learned from a chat, as `harbor thread <id> --json` reads it. */
export interface ThreadLearning {
  /** The capture's id. */
  readonly id: string;
  /** `lrn_xxxx`, the id the agent was shown. */
  readonly shortId: string | null;
  /** The rule as Harbor wrote it down. */
  readonly text: string;
  /** CONVENTION, PATTERN, GOTCHA or FACT. */
  readonly kind: string | null;
  readonly status: ThreadLearningStatus;
  readonly createdAt: string;
  /** The agent session it came from. */
  readonly sessionId: string;
  /** The person's own words it was read from, when Harbor kept them. */
  readonly said: string | null;
  /** The review item it became, once suggested. */
  readonly recommendationId: string | null;
  /** The rule it landed as, once approved. */
  readonly rule: {
    readonly type: "convention" | "fact";
    readonly id: string;
  } | null;
  /** Index in `messages` of the person's message it came from, or null. */
  readonly messageIndex: number | null;
}

/** One call Harbor's guard stopped in a chat. */
export interface ThreadBlock {
  readonly at: string;
  /** "denied": refused; "asked": held for the person's OK in the agent's own prompt. */
  readonly outcome: "denied" | "asked";
  readonly mode: "block" | "hold";
  readonly via: "command" | "file" | "mcp";
  /** The command, "<Tool> <path>", or the MCP call, secrets masked. */
  readonly subject: string;
  readonly ruleId: string;
  /** What the rule says, in its own words. */
  readonly rule: string;
  /** The code `harbor allow-once` and `harbor dispute` take. */
  readonly code: string | null;
  /** Index in `messages` of the person's message whose turn it happened in, or null. */
  readonly messageIndex: number | null;
}

/**
 * A turn Harbor sent back: an armed rule (Hold or Block) the turn broke anyway, found by
 * the turn check at the turn's end, and the agent sent back once to fix it.
 */
export interface ThreadSentBack {
  readonly at: string;
  readonly mode: "block" | "hold";
  readonly via: "command" | "file";
  /** The command, or "Edit <path>" / "Write <path>", that broke it, secrets masked. */
  readonly subject: string;
  readonly ruleId: string;
  /** What the rule says, in its own words. */
  readonly rule: string;
  /** Index in `messages` of the person's message whose turn it was, or null. */
  readonly messageIndex: number | null;
}

/**
 * A message another agent session sent into this chat (a teammate's report), as the
 * CLI reads it off the transcript (`thread-injected.ts`). Never the person's words.
 */
export interface ThreadPeerMessage {
  /** The sending session's name. */
  readonly from: string;
  readonly summary: string | null;
  /** Its body, plain text (Markdown), unescaped. */
  readonly text: string;
  readonly at: string | null;
  /** Index in `messages` of the message it came after, or null. */
  readonly messageIndex: number | null;
}

/** One earlier chat in the folder's repo, for a new chat's "Where you left off" card. */
export interface LeftOffChat {
  readonly vendor: string;
  readonly sessionId: string;
  /** When it was last seen (ISO). */
  readonly at: string;
  /** Its first ask, cut. */
  readonly title: string;
  /** The start of its last reply, plain text; its last ask when none was kept. */
  readonly summary: string;
  /** "asks" for a chat whose agent hands Harbor no reply (Codex run by the app). */
  readonly summaryFrom: "reply" | "asks";
  /** The agent's own plan, its last to-do list; null when none. Absent from an older app. */
  readonly plan?: readonly ThreadPlanItem[] | null;
  /** The names of the files it changed, at most six. Absent from an older app. */
  readonly files?: readonly string[];
  /** How many plan steps are not done. Absent from an older app. */
  readonly open?: number;
}

/** A how-to the agent saved in a chat with Harbor's tool. */
export interface ThreadHowTo {
  readonly at: string;
  /** The page's title, as the agent gave it. */
  readonly title: string;
  /** "live": agents get it now; "waiting": it waits for a person in Review. */
  readonly state: "live" | "waiting";
  /** Index in `messages` of the person's message whose turn it happened in, or null. */
  readonly messageIndex: number | null;
}

export type ThreadReply =
  | { ok: true; thread: ThreadDetail }
  | { ok: false; error: string };

/** The part of `window.harbor` this page uses; absent in a browser and in an app from before it. */
export interface ThreadsBridge {
  threads?(): Promise<ThreadsReply>;
  /**
   * The AI titles kept for these chats; the rest are queued for the person's own agent and
   * arrive on `onChatTitle` (`ai-titles.ts`). Absent in an app from before AI titles.
   */
  chatTitles?(request: {
    chats: Array<{ id: string; vendor: string; asks: string[] }>;
  }): Promise<{ titles: Record<string, string> }>;
  onChatTitle?(
    listener: (event: { id: string; title: string }) => void,
  ): () => void;
  /** Absent in an app from before the whole chat could be read. */
  thread?(
    id: string,
    options?: { waitLearned?: boolean },
  ): Promise<ThreadReply>;
  /** Absent in an app from before the box could write to the agent. */
  sendToThread?(request: ThreadSendRequest): Promise<ThreadSendReply>;
  stopThread?(threadId: string): Promise<{ ok: boolean }>;
  /**
   * The answer running in this chat, for a page that lost it (a reload): its
   * events so far, and its further events come to this page. Null when none
   * runs. Absent in an app from before a page could rejoin a run.
   */
  threadRunning?(threadId: string): Promise<ThreadRunning | null>;
  /**
   * Every chat the app runs an answer in, so a page that lost them (a reload, a
   * window opened again) lists them as running. Absent in an app from before it.
   */
  threadsRunning?(): Promise<RunningThread[]>;
  /**
   * "Send now" while Claude Code answers: the words go to the running agent,
   * which reads them after its current step, with no stop. `live: false` when
   * this agent or run cannot take them. Absent in an app from before it.
   */
  steerThread?(request: {
    threadId: string;
    text: string;
  }): Promise<ThreadSteerReply>;
  /**
   * The person's plan for an agent's account (the default one when left out)
   * as its newest run reported it. Absent in an older app.
   */
  agentPlan?(vendor: string, account?: string): Promise<AgentPlanUsage | null>;
  /** Every account of Claude Code and Codex (`agent-accounts.ts`). Absent in an app from before accounts. */
  agentAccounts?(): Promise<{ accounts: AgentAccount[] }>;
  /** Add a named account; answers the command that signs in to it. */
  addAgentAccount?(request: {
    vendor: string;
    name: string;
  }): Promise<
    | { ok: true; account: AgentAccount; signIn: string }
    | { ok: false; error: string }
  >;
  /** Forget an added account and remove its folder. */
  removeAgentAccount?(request: {
    vendor: string;
    account: string;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** The command that signs in to an account. */
  agentSignIn?(request: {
    vendor: string;
    account: string;
  }): Promise<{ ok: true; command: string } | { ok: false; error: string }>;
  /** Absent in an app from before the box took images. */
  attachToThread?(images: ThreadAttachImage[]): Promise<ThreadAttachReply>;
  /** One image a person put in a message, as a `data:` URL. Absent in an app from before images showed. */
  threadImage?(request: {
    threadId: string;
    ref: string;
  }): Promise<ThreadImageReply>;
  onThreadEvent?(listener: (event: ThreadRunEvent) => void): () => void;
  /** Absent in an app from before approvals in the chat. */
  answerApproval?(answer: ThreadApprovalAnswer): Promise<{ ok: boolean }>;
  /** Absent in an app from before Harbor answered asks itself. */
  forgetApprovalGrant?(request: {
    threadId: string;
    grantId: string;
  }): Promise<{ ok: boolean }>;
  /** A new chat's "Where you left off": the folder repo's last chats. Absent in an older app. */
  leftOff?(request: {
    cwd: string;
    /** Chats to leave out with all their sessions: the one open beside the new chat. */
    exclude?: string[];
  }): Promise<
    | { ok: true; chats: LeftOffChat[]; block?: string | null }
    | { ok: false; error: string }
  >;
  /**
   * The turn check after a Codex turn (its own Stop hook cannot send it back):
   * `followUp` is the one message the agent gets next. Absent in an older app.
   */
  checkTurn?(request: { threadId: string; cwd: string }): Promise<
    | {
        ok: true;
        followUp: string | null;
        notice: string | null;
        rules: string[];
      }
    | { ok: false; error: string }
  >;
  agentCatalog?(): Promise<AgentCatalog>;
  /** The dock badge: how many chats wait on you; 0 clears it. Absent in an older app. */
  setBadgeCount?(count: number): void;
  /** Open any file in the chosen code editor ("Open files in"). Absent in an older app. */
  openInEditor?(path: string): Promise<OpenInEditorReply>;
  /** Open a chat's folder in the chosen code editor. Absent in an older app. */
  openFolderInEditor?(path: string): Promise<OpenInEditorReply>;
  /**
   * Open a file an agent named by its kind: an image, PDF, video or sound in the
   * system's viewer, a folder in Finder, the rest in the code editor. Absent in an older app.
   */
  openFile?(path: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * A thumbnail's bytes for an image an agent named: PNG, JPEG, GIF or WebP, 8 MB
   * at most. With the `mtimeMs` the page has, an unchanged file comes back
   * `unchanged`. Absent in an older app.
   */
  fileImage?(request: {
    path: string;
    mtimeMs?: number;
  }): Promise<FileImageReply>;
  /**
   * A text file's words for the in-app file view: a plain file of at most 2 MB
   * with no NUL byte in its first 8 KB. With the `mtimeMs` the page has, an
   * unchanged file comes back `unchanged`. Absent in an older app.
   */
  readTextFile?(request: {
    path: string;
    mtimeMs?: number;
  }): Promise<TextFileReply>;
  /** The folder's files for `@` in the box (`git ls-files`). Absent in an older app. */
  threadFiles?(request: { cwd: string }): Promise<ThreadFilesReply>;
  /** Claude Code's own custom commands for `/` in the box. Absent in an older app. */
  agentCommands?(request: {
    cwd: string;
    vendor: string;
  }): Promise<AgentCommandsReply>;
  /** "In a new worktree": a new branch and worktree beside the repo. Absent in an older app. */
  createWorktree?(request: {
    cwd: string;
    prompt: string;
    /** The branch to start from (Branch picker); absent: the current commit. */
    base?: string | null;
  }): Promise<WorktreeCreateReply>;
  /** Remove a chat's worktree, never its branch. Absent in an older app. */
  removeWorktree?(request: {
    path: string;
    force?: boolean;
  }): Promise<WorktreeRemoveReply>;
  /**
   * A folder for a new chat: `pick` opens the folder picker, `plain` answers
   * `~/Harbor Chats` for a chat with no project. Absent in an older app.
   */
  chatFolder?(kind: "pick" | "plain"): Promise<ChatFolderReply>;
}

/** A folder for a new chat, a Cancel in the picker, or why not. */
export type ChatFolderReply =
  | { ok: true; folder: string }
  | { ok: false; cancelled: true }
  | { ok: false; error: string };

/** The worktree made for a new chat: the folder it runs in and its new branch. */
export type WorktreeCreateReply =
  | { ok: true; path: string; branch: string; repo: string }
  | { ok: false; error: string };

/** A worktree removed (its branch kept), or why not; `dirty` waits for a yes. */
export type WorktreeRemoveReply =
  | { ok: true; branch: string | null }
  | { ok: false; error: string; dirty?: boolean; files?: number };

/** The files in a chat's folder, capped, or why there are none. */
export type ThreadFilesReply =
  | { ok: true; state: "repo"; files: string[]; capped: boolean }
  | { ok: true; state: "not-a-repo" }
  | { ok: false; error: string };

/** One of the agent's own custom commands, as typed after `/`. */
export interface AgentCommand {
  name: string;
  scope: "project" | "user";
  description: string;
}

export type AgentCommandsReply =
  | { ok: true; commands: AgentCommand[] }
  | { ok: false; error: string };

/** A thumbnail of an image file: its bytes, `unchanged` when the page has them, or why not. */
export type FileImageReply =
  | { ok: true; mtimeMs: number; dataUrl: string }
  | { ok: true; mtimeMs: number; unchanged: true }
  | { ok: false; error: string };

/** Why a text file could not be shown, as the app says it. */
export type TextFileProblem =
  | "missing"
  | "too-big"
  | "binary"
  | "bad-path"
  | "unreadable";

/** A text file's words, `unchanged` when the page has them, or why not. */
export type TextFileReply =
  | { ok: true; mtimeMs: number; text: string; size: number }
  | { ok: true; mtimeMs: number; unchanged: true }
  | { ok: false; problem: TextFileProblem; error: string };

/** How "Open in editor" went: the editor it opened in, or why not. */
export type OpenInEditorReply =
  | { ok: true; editor: string }
  | { ok: false; error: string };

/** A model an agent can run with, as its own CLI names it. */
export interface AgentModel {
  id: string;
  label: string;
  note?: string;
  /** False: in the agent's catalog, but the signed-in account's plan cannot use it. */
  onAccount?: false;
}

/** One agent on this computer: installed or not, and the models it offers. */
export interface AgentCatalogEntry {
  vendor: string;
  name: string;
  installed: boolean;
  version: string | null;
  /** What the model picker offers; empty means the agent's default only. */
  models: AgentModel[];
  /**
   * The model it runs on when none is picked: the person's own default in the
   * agent's settings, when readable; the first one the account can use when
   * that one is not on the account (`settingNotOnAccount`).
   */
  defaultModel: string | null;
  /** The model the person's settings name, when the account cannot use it. */
  settingNotOnAccount?: string;
  /** How hard it thinks by its own config; absent from an older app. */
  effort?: AgentEffortSetting;
}

/** An agent's own effort setting: its level, and per model id where it keeps one. */
export interface AgentEffortSetting {
  level: RunEffort | null;
  byModel: Record<string, RunEffort>;
}

export interface AgentCatalog {
  agents: AgentCatalogEntry[];
}

/**
 * How much the agent may do on its own while it answers from Harbor:
 * "ask" asks you in the chat before anything more than reading (Claude Code;
 * the other agents refuse it),
 * "edits" lets it change files in the folder, "full" lets it run anything,
 * "plan" has it read and propose a plan, changing nothing.
 */
export type RunMode = "ask" | "edits" | "full" | "plan";

/** How hard the agent thinks, where its CLI takes a level (`composer-options.ts`). */
export type RunEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Words for the agent in a chat, sent from the box under it. */
export interface ThreadSendRequest {
  id: string;
  vendor: string;
  cwd: string;
  text: string;
  mode: RunMode;
  /** The model to run with; null keeps the agent's own default. */
  model: string | null;
  /** A chat that does not exist yet: `id` is a fresh UUID for it. */
  newChat: boolean;
  /** Images for the agent: the paths `attachToThread` answered. */
  images?: string[];
  /** How hard the agent thinks; absent or null keeps the agent's own default. */
  effort?: RunEffort | null;
  /** A second opinion: the agent reads and answers, and may change nothing. */
  lookOnly?: boolean;
  /** False when the person switched off a new chat's "Where you left off" card. */
  leftOff?: boolean;
  /** A new chat: the chats its card left out (the one open beside it), by session ids. */
  leftOffExclude?: string[];
  /** A new Claude Code chat that starts as a copy of this one, for a chat running in another window. */
  forkOf?: string;
  /** The agent's added account to run on; absent for the default one. */
  account?: string;
}

/** One account of an agent (the desktop app's `agent-accounts.ts`). */
export interface AgentAccount {
  readonly vendor: string;
  /** `default` for the agent's normal account. */
  readonly id: string;
  /** "Default", "Work", "Personal". */
  readonly name: string;
  readonly isDefault: boolean;
}

/** One image for the agent: its MIME type and its bytes. */
export interface ThreadAttachImage {
  type: string;
  data: Uint8Array;
}

/** Where the desktop app kept the images, or why it could not. */
export type ThreadAttachReply =
  | { ok: true; paths: string[] }
  | { ok: false; error: string };

/** The agents the box can write to from Harbor today. */
export const WRITABLE_AGENTS = [
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
  "antigravity",
] as const;

export type ThreadSendReply =
  | { ok: true; runId: string }
  | { ok: false; error: string };

/** The answer running in a chat, as the app gives it back to a page that lost it. */
/** A chat the app runs an answer in, as the list asks for them (`threadsRunning`). */
export interface RunningThread {
  /** The chat's id: a new chat's own id once its agent said one. */
  threadId: string;
  vendor: string;
  cwd: string;
}

export interface ThreadRunning {
  runId: string;
  vendor: string;
  /** When the message went (ISO). */
  startedAt: string;
  /** The words the agent got. */
  text: string;
  mode: RunMode;
  model: string | null;
  effort: RunEffort | null;
  /** What it streamed so far that the chat shows, in order. */
  /**
   * A turn the agent took by itself after its answer ended (a background command it
   * started finished): no message of yours started it, and `text` is empty.
   */
  own?: boolean;
  events: ThreadRunEvent[];
}

/** The words went to the running agent, or why not; `live: false` sends them as the next turn instead. */
export type ThreadSteerReply =
  | { ok: true }
  | { ok: false; error: string; live: false };

/**
 * The agents whose running answer takes more words without a stop ("Send
 * now"): Claude Code reads stream-json lines on stdin while it works. The
 * others read their message once, so there it is a stop and a new turn.
 */
export const LIVE_STEER_AGENTS: readonly string[] = ["claude"];

/**
 * What an agent asked Harbor to save while it answered (`harbor_record_learning`),
 * read off the tool call's input by the app.
 */
export interface HarborSave {
  /** The tool call's id, which its result names; null when the agent gives none. */
  readonly call: string | null;
  /** The learning's words, as the agent sent them. */
  readonly text: string;
  /** CONVENTION, PATTERN, GOTCHA, PREFERENCE or FACT; null when the agent sent none. */
  readonly type: string | null;
}

/** What Harbor answered a save, read off the tool's result. */
export interface HarborSaveResult {
  /** The id Harbor gave it (`lrn_xxxx`, `pref_<id>`); null when nothing new was saved. */
  readonly ref: string | null;
  /** Agents get it now; false while it waits for review. */
  readonly live: boolean;
}

/** What the agent does while it answers, as the app streams it. */
export type ThreadRunEvent =
  /**
   * Words the agent finished. `replaces` names the growing words (`text-delta`
   * keys) these are the whole of: they take the place of the first, and the
   * rest go. Empty words with `replaces` take the growing words away.
   */
  | {
      runId: string;
      threadId: string;
      kind: "text";
      text: string;
      replaces?: string[];
    }
  /** Words as the agent writes them: append `text` to the growing words named `key`. */
  | {
      runId: string;
      threadId: string;
      kind: "text-delta";
      key: string;
      text: string;
    }
  | {
      runId: string;
      threadId: string;
      kind: "tool";
      name: string;
      detail: string;
      /** Harbor's own save tool: what the agent asked it to save. */
      saved?: HarborSave;
    }
  /** What Harbor answered the save `call` names. */
  | ({
      runId: string;
      threadId: string;
      kind: "harbor-saved";
      call: string;
    } & HarborSaveResult)
  | {
      runId: string;
      threadId: string;
      kind: "done";
      ok: boolean;
      error?: string;
      /** It ended because the agent's usage ran out (the desktop app's `limit-end.ts`). */
      limit?: RunLimit;
    }
  /** The agent's own id for this chat, once known (a new Codex chat gets its id from Codex). */
  | { runId: string; threadId: string; kind: "session"; sessionId: string }
  /** A plan the agent handed over in plan mode through a tool of its own (Claude Code). */
  | { runId: string; threadId: string; kind: "plan"; text: string }
  /** The agent wants to do something that needs your OK. */
  | { runId: string; threadId: string; kind: "approval"; approval: ApprovalAsk }
  /** A card was answered: by you, by "Allow for this chat", or after 10 minutes with no answer. */
  | {
      runId: string;
      threadId: string;
      kind: "approval-done";
      approvalId: string;
      decision: "allow" | "deny";
    }
  /** Harbor answered an ask itself, from a yes you gave before or a command that only reads: no card, one quiet line. */
  | {
      runId: string;
      threadId: string;
      kind: "approval-auto";
      auto: ApprovalAuto;
    }
  /** The agent reported the person's plan anew (sign-in, limits). */
  | {
      runId: string;
      threadId: string;
      kind: "agent-plan";
      plan: AgentPlanUsage;
    }
  /** The agent printed something, shown or not, at most every 15 seconds: it is not stuck. */
  | { runId: string; threadId: string; kind: "alive" }
  /** Claude Code is compacting the chat: nothing prints until the summary is written. */
  | { runId: string; threadId: string; kind: "compacting" };

/**
 * An ask Harbor answered for you: `chat` is "Allow for this chat" on the same
 * command (or tool) earlier in this chat, `allow-once` is your
 * `harbor allow-once` for this exact call, `read-only` is a shell command
 * Harbor proved only reads. `count` is how many asks Harbor has answered in
 * this chat since the app started.
 */
export interface ApprovalAuto {
  autoId: string;
  tool: string;
  action: ApprovalAsk["action"];
  /** The command, file, address or tool, as a card would have named it. */
  detail: string;
  why: "chat" | "allow-once" | "read-only";
  /** The chat's grant that answered (`chat` only): forgetting it asks next time. */
  grantId: string | null;
  /** The guardrail your allow-once lifted (`allow-once` only). */
  rule: { id: string; text: string } | null;
  /** What you typed to `harbor allow-once`, when you typed a reason. */
  reason: string | null;
  at: string;
  count: number;
}

/** One call the agent wants to make that needs your OK, as the app describes it. */
export interface ApprovalAsk {
  approvalId: string;
  /** The agent's own name for the tool (`Bash`, `Edit`, `mcp__github__create_pr`). */
  tool: string;
  action: "run" | "edit" | "write" | "fetch" | "use";
  /** The one line it names: the command, file, address or tool. */
  detail: string;
  /** The agent's own word on why, or the tool's server; null when none. */
  note: string | null;
  /** The command in full, a file's new text, or the input as JSON. */
  body: string | null;
  diff: { before: string; after: string } | null;
  file: string | null;
  /** What "Allow for this chat" covers, in words. */
  scope: string;
  cwd: string;
  /** When no answer becomes a no. */
  expiresAt: string;
  /**
   * The Harbor rule that made the agent ask (a guardrail in Hold), when one
   * did. Null or absent when the agent asks on its own, or from an older app.
   */
  rule?: { id: string; text: string } | null;
}

/** Your answer to a card. */
export type ApprovalDecision = "allow" | "allow-always" | "deny";

export interface ThreadApprovalAnswer {
  runId: string;
  approvalId: string;
  decision: ApprovalDecision;
  reason?: string;
}

export function isWritableAgent(vendor: string): boolean {
  return WRITABLE_AGENTS.some((agent) => agent === vendor);
}

/** Where the box can write: any agent Harbor runs, in a known folder. */
export function canWriteTo(thread: AgentThread): boolean {
  return isWritableAgent(thread.vendor) && thread.cwd !== null;
}

/** The folders chats ran in, newest first, for starting a new chat in one. */
export function recentFolders(threads: readonly AgentThread[]): string[] {
  const seen: string[] = [];
  for (const thread of threads) {
    // A worktree Harbor made for one chat is that chat's: a new chat started
    // there branched off the last chat's branch, or failed once it was removed.
    if (!thread.cwd || harborWorktreeOf(thread.cwd) !== null) continue;
    if (!seen.includes(thread.cwd)) seen.push(thread.cwd);
  }
  return seen;
}

/**
 * Every folder a new chat can start in: `chosen` first when it is in neither
 * list (a folder just picked, or `~/Harbor Chats`), then the folders chats ran
 * in, newest first, then the projects Harbor lists that no chat ran in yet, by
 * name. A project added on the Projects page shows up here before its first chat.
 */
export function newChatFolders(
  recent: readonly string[],
  projects: readonly string[],
  chosen: string | null = null,
): string[] {
  const unused = projects
    .filter((path) => !recent.includes(path))
    .sort((a, b) => a.localeCompare(b));
  const all = [...recent, ...new Set(unused)];
  return chosen && !all.includes(chosen) ? [chosen, ...all] : all;
}

/** A folder as the person reads it: `~` for the home folder. */
export function shortFolder(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~");
}

/** One line of the chat as drawn: a message, or one of Harbor's events. */
export type ChatLine =
  | { readonly kind: "message"; readonly message: ThreadMessage }
  | {
      readonly kind: "event";
      readonly event: ThreadEvent;
      readonly count: number;
    }
  | { readonly kind: "learned"; readonly learning: ThreadLearning }
  | { readonly kind: "stopped"; readonly block: ThreadBlock }
  | { readonly kind: "sent-back"; readonly sentBack: ThreadSentBack }
  | { readonly kind: "howto"; readonly howTo: ThreadHowTo }
  | { readonly kind: "peer"; readonly peer: ThreadPeerMessage }
  /** The subagents one turn started, drawn as one block. */
  | { readonly kind: "agents"; readonly agents: readonly ThreadSubagent[] };

/** When a line happened, for the date over it. */
export function lineAt(line: ChatLine): string | null {
  if (line.kind === "message") return line.message.at;
  if (line.kind === "event") return line.event.at;
  if (line.kind === "learned") return line.learning.createdAt;
  if (line.kind === "howto") return line.howTo.at;
  if (line.kind === "sent-back") return line.sentBack.at;
  if (line.kind === "peer") return line.peer.at;
  if (line.kind === "agents") return line.agents[0]?.startedAt ?? null;
  return line.block.at;
}

function timeOf(at: string | null): number {
  return at ? Date.parse(at) : Number.NaN;
}

/**
 * The chat as drawn: messages in order, with Harbor's events placed where they
 * happened. Events of one kind in a row (between the same two messages) fold
 * into one line with a count, so 15 updates in one turn read as one line.
 * Events from before the first shown message belong to older words and are
 * left out, except the first prompt's rules; events after the last message
 * come last.
 */
export function chatLines(
  messages: readonly ThreadMessage[],
  events: readonly ThreadEvent[],
  memory: {
    readonly learned?: readonly ThreadLearning[] | null;
    readonly blocked?: readonly ThreadBlock[];
    readonly sentBack?: readonly ThreadSentBack[];
    readonly howTos?: readonly ThreadHowTo[] | null;
    readonly peers?: readonly ThreadPeerMessage[];
    readonly subagents?: readonly ThreadSubagent[] | null;
  } = {},
): ChatLine[] {
  return withMemory(timedLines(messages, events), messages, memory);
}

/**
 * Harbor's learned and stopped lines, each under the person's message whose turn
 * it came from: a learning right under the words it was read from, a stop under
 * the ask the agent was working on. One with no message here goes where its
 * time falls (`byTime`).
 */
function withMemory(
  lines: ChatLine[],
  messages: readonly ThreadMessage[],
  memory: {
    readonly learned?: readonly ThreadLearning[] | null;
    readonly blocked?: readonly ThreadBlock[];
    readonly sentBack?: readonly ThreadSentBack[];
    readonly howTos?: readonly ThreadHowTo[] | null;
    readonly peers?: readonly ThreadPeerMessage[];
    readonly subagents?: readonly ThreadSubagent[] | null;
  },
): ChatLine[] {
  const extra: { index: number | null; line: ChatLine }[] = [
    ...(memory.learned ?? []).map((learning) => ({
      index: learning.messageIndex,
      line: { kind: "learned", learning } as const,
    })),
    ...(memory.blocked ?? []).map((block) => ({
      index: block.messageIndex,
      line: { kind: "stopped", block } as const,
    })),
    ...(memory.sentBack ?? []).map((sentBack) => ({
      index: sentBack.messageIndex,
      line: { kind: "sent-back", sentBack } as const,
    })),
    ...(memory.howTos ?? []).map((howTo) => ({
      index: howTo.messageIndex,
      line: { kind: "howto", howTo } as const,
    })),
    ...(memory.peers ?? []).map((peer) => ({
      index: peer.messageIndex,
      line: { kind: "peer", peer } as const,
    })),
    ...subagentGroups(memory.subagents ?? []).map((agents) => ({
      index: agents[0]?.messageIndex ?? null,
      line: { kind: "agents", agents } as const,
    })),
  ];
  if (extra.length === 0) return lines;
  const byMessage = new Map<ThreadMessage, ChatLine[]>();
  const unplaced: ChatLine[] = [];
  for (const { index, line } of extra) {
    const message = index === null ? undefined : messages[index];
    if (!message) {
      unplaced.push(line);
      continue;
    }
    byMessage.set(message, [...(byMessage.get(message) ?? []), line]);
  }
  const placed: ChatLine[] = [];
  for (const line of lines) {
    placed.push(line);
    if (line.kind === "message")
      placed.push(...(byMessage.get(line.message) ?? []));
  }
  return byTime(placed, unplaced);
}

/**
 * Lines with no message of this chat to sit under (read from words not shown
 * here), each where its time falls: before the first line that came after it.
 * One with no time, or newer than every line, goes at the foot. Put at the
 * foot whatever their time, old lines rose under every new answer as if just
 * learned (2026-12-14).
 */
function byTime(placed: ChatLine[], unplaced: readonly ChatLine[]): ChatLine[] {
  if (unplaced.length === 0) return placed;
  const out = [...placed];
  const atFoot: ChatLine[] = [];
  const sorted = [...unplaced].sort(
    (a, b) => timeOf(lineAt(a)) - timeOf(lineAt(b)),
  );
  for (const line of sorted) {
    const at = timeOf(lineAt(line));
    if (Number.isNaN(at)) {
      atFoot.push(line);
      continue;
    }
    const before = out.findIndex((other) => {
      if (other.kind !== "message") return false;
      const otherAt = timeOf(lineAt(other));
      return !Number.isNaN(otherAt) && otherAt > at;
    });
    if (before === -1) atFoot.push(line);
    else out.splice(before, 0, line);
  }
  return [...out, ...atFoot];
}

/** The subagents grouped by the turn that started them, in order: one block per turn. */
function subagentGroups(
  subagents: readonly ThreadSubagent[],
): ThreadSubagent[][] {
  const groups = new Map<number | null, ThreadSubagent[]>();
  for (const agent of subagents) {
    groups.set(agent.messageIndex, [
      ...(groups.get(agent.messageIndex) ?? []),
      agent,
    ]);
  }
  return [...groups.values()];
}

function timedLines(
  messages: readonly ThreadMessage[],
  events: readonly ThreadEvent[],
): ChatLine[] {
  const pending = [...events].sort((a, b) => timeOf(a.at) - timeOf(b.at));
  const lines: ChatLine[] = [];
  const pushEvent = (event: ThreadEvent): void => {
    const last = lines[lines.length - 1];
    // Each compaction is its own line: it says what was typed and answered.
    if (
      last?.kind === "event" &&
      last.event.kind === event.kind &&
      event.kind !== "compacted"
    ) {
      lines[lines.length - 1] = { ...last, count: last.count + 1 };
      return;
    }
    lines.push({ kind: "event", event, count: 1 });
  };
  const firstAt = timeOf(messages[0]?.at ?? null);
  let index = 0;
  if (!Number.isNaN(firstAt)) {
    const older = pending.filter((event) => timeOf(event.at) < firstAt);
    for (const event of older) if (event.kind === "start") pushEvent(event);
    index = older.length;
  } else if (messages.length > 0) {
    // The first message has no time (Antigravity's older turns): the first prompt's
    // rules still open the chat, not the first message that has one.
    const starts = pending.filter((event) => event.kind === "start");
    for (const event of starts) pushEvent(event);
    pending.splice(
      0,
      pending.length,
      ...pending.filter((event) => event.kind !== "start"),
    );
  }
  for (const message of messages) {
    const at = timeOf(message.at);
    while (index < pending.length && !Number.isNaN(at)) {
      const next = pending[index];
      if (!next || timeOf(next.at) > at) break;
      pushEvent(next);
      index += 1;
    }
    lines.push({ kind: "message", message });
  }
  for (const event of pending.slice(index)) pushEvent(event);
  return lines;
}

/** The chat from what the thread list already has: the kept prompts, Harbor's counts, the last reply. */
export function snapshotLines(thread: AgentThread): ChatLine[] {
  const { delivery } = thread;
  const lines: ChatLine[] = [];
  const startAt = thread.prompts[0]?.at ?? thread.at;
  if (delivery.start > 0) {
    lines.push({
      kind: "event",
      event: { kind: "start", at: startAt },
      count: 1,
    });
  }
  for (const prompt of thread.prompts) {
    lines.push({
      kind: "message",
      message: { role: "user", text: prompt.text, at: prompt.at },
    });
  }
  if (delivery.updates > 0) {
    lines.push({
      kind: "event",
      event: { kind: "update", at: thread.at },
      count: delivery.updates,
    });
  }
  if (delivery.afterCompact > 0) {
    lines.push({
      kind: "event",
      event: { kind: "afterCompact", at: thread.at },
      count: delivery.afterCompact,
    });
  }
  if (thread.reply) {
    lines.push({
      kind: "message",
      message: { role: "agent", text: thread.reply, at: thread.at },
    });
  }
  return lines;
}

export function threadsBridge(): ThreadsBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** The agent's id when it is one Harbor knows, so the page can show its logo. */
export function agentIdOf(vendor: string): AgentId | null {
  return AGENT_IDS.find((id) => id === vendor) ?? null;
}

/**
 * The agent's logo id: one Harbor's knowledge reads, or a chat-only agent
 * (Antigravity), so a chat shows the right mark; null for any other.
 */
export function logoIdOf(vendor: string): LogoId | null {
  return agentIdOf(vendor) ?? (isChatOnlyAgent(vendor) ? vendor : null);
}

/** "Claude Code", or the vendor's own word for an agent Harbor has no name for. */
export function agentName(vendor: string): string {
  const id = logoIdOf(vendor);
  return id ? logoName(id) : vendor;
}

/** "handoff pick <id>", as the app sends it to pick up one handoff. */
const PICK_BY_ID_WORDS = /^\/?handoff pick [a-z0-9]{20,40}[.!]?$/i;

/**
 * A prompt as a title: one line, without the agent's "[Image #2]" markers,
 * and a bare link shown as its site ("linkedin.com"), so a list row reads.
 */
export function promptTitle(text: string): string {
  // The app's own pickup words carry an id for the hooks, not for reading
  // (`handoffs.ts` `pickPrompt`).
  if (PICK_BY_ID_WORDS.test(text.trim())) return "Picked up a handoff";
  return text
    .replace(/\[Image #\d+\]/g, " ")
    .replace(/https?:\/\/(?:www\.)?([^/\s]+)\S*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** How a fork or a switch began what it carried before the fence (`splitForked`, `splitSwitched`). */
const OLD_CARRIED_START =
  /^\s*(?:This chat carries on from an earlier chat with you, |Harbor moved this chat (?:back )?to you from )/;
/** And how it ended it: the person's own words follow. */
const OLD_CARRIED_END =
  /(?:Carry on from there|That is all Harbor carried)\. My next message:/;

/**
 * A prompt without the chat Harbor carried into it (a fork or a switch), in
 * the fence or the formats before it, the way `hooks/_carried.mjs` reads it.
 * One kept cut short before the carried part ended is all carried: "".
 */
function ownPromptWords(text: string): string {
  const fenced = splitCarried(text);
  if (fenced) return fenced.rest;
  if (!OLD_CARRIED_START.test(text)) return text;
  const end = OLD_CARRIED_END.exec(text);
  return end ? text.slice(end.index + end[0].length) : "";
}

/**
 * What the list, Cmd+K and search call a thread: the CLI's title (`hooks/_title.mjs`), its
 * first substantive ask over every session of the chat, cleaned. From an older CLI, the same
 * rule over the prompts it kept (`chat-title.ts`). The person's own rename wins over both
 * (`titleOf` in `thread-marks.ts`).
 */
export function threadTitle(thread: AgentThread): string {
  const kept = thread.title?.trim() ?? "";
  if (kept !== "") return kept;
  return chatTitle(
    thread.prompts.map((prompt) => ownPromptWords(prompt.text)),
    agentName(thread.vendor),
    thread.repo,
  );
}

/** "4m", "3h", "2d": how long ago, for the list. */
export function agoLabel(at: string, now: Date): string {
  const minutes = Math.max(
    0,
    Math.round((now.getTime() - Date.parse(at)) / 60_000),
  );
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** The repos the threads ran in, for the project filter, A to Z. */
export function threadRepos(threads: readonly AgentThread[]): string[] {
  const repos = new Set<string>();
  for (const thread of threads) if (thread.repo) repos.add(thread.repo);
  return [...repos].sort((a, b) => a.localeCompare(b));
}

/** The agents that have threads, in Harbor's usual agent order. */
export function threadAgents(threads: readonly AgentThread[]): string[] {
  const seen = new Set(threads.map((t) => t.vendor));
  const known: string[] = AGENT_IDS.filter((id) => seen.has(id));
  const other = [...seen].filter((v) => !agentIdOf(v)).sort();
  return [...known, ...other];
}

export interface ThreadFilter {
  readonly query: string;
  readonly repo: string | null;
  readonly agent: string | null;
}

export function filterThreads(
  threads: readonly AgentThread[],
  filter: ThreadFilter,
): AgentThread[] {
  const words = filter.query.trim().toLowerCase();
  return threads.filter((thread) => {
    if (filter.repo && thread.repo !== filter.repo) return false;
    if (filter.agent && thread.vendor !== filter.agent) return false;
    if (words === "") return true;
    // The title the list shows and every ask: the prompts kept are only the
    // newest few, so a chat was not found by the words of its own title.
    const text = [
      threadTitle(thread),
      ...(thread.asks ?? []),
      ...thread.prompts.map((p) => p.text),
      thread.reply ?? "",
      thread.repo ?? "",
      thread.branch ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return text.includes(words);
  });
}

/** True when Harbor sent anything at all in the thread. */
export function sentAnything(delivery: ThreadDelivery): boolean {
  return delivery.start + delivery.updates + delivery.afterCompact > 0;
}
