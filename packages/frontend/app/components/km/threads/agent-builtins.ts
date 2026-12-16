/**
 * The agents' own built-in commands the box offers under `/`, per agent, and
 * only those that work the way Harbor runs the agent: headless, one turn per
 * message (`claude -p --resume <id>`, `codex exec resume <id>`, `copilot
 * --prompt`, `gemini --prompt`, `opencode run`, `cursor-agent -p`; desktop
 * `runners/`).
 *
 * Two kinds:
 * - Sent: the words go to the agent as a normal turn, and the agent runs the
 *   command itself. Claude Code runs these in print mode: `/compact` (a local
 *   command marked for non-interactive use), `/init` (a prompt command) and
 *   the bundled `/code-review` skill. Codex runs none: `codex exec` hands the
 *   words to the model as they are, so a `/compact` there is just text.
 * - Done by Harbor: `/usage` and `/context` read the chat's own usage, which
 *   Harbor reads from the agent's own record (every agent but Cursor, which
 *   records none); `/model` and `/effort` open the box's own pickers (`/effort`
 *   only for an agent that takes a level). These never reach the agent.
 *
 * Interactive-only commands (`/resume`, `/permissions`, `/status`, `/memory`,
 * Codex's whole slash menu) are left out: in a headless run they do nothing.
 */

import {
  contextLabel,
  costLabel,
  currentLimits,
  limitValue,
  type ThreadUsage,
  tokensLabel,
  usageTokensLabel,
} from "./model";

/** What a command does when it is sent. */
export type BuiltinRun =
  /** Goes to the agent as a turn. */
  | "agent"
  /** Harbor says what the chat used. */
  | "usage"
  /** Harbor says how full the context is. */
  | "context"
  /** Opens the model picker. */
  | "model"
  /** Opens the effort picker. */
  | "effort";

export interface AgentBuiltin {
  /** The name after `/`. */
  name: string;
  /** Other names that do the same (`/cost` for `/usage`). */
  aliases?: readonly string[];
  /** The menu's line, in plain words. */
  hint: string;
  runs: BuiltinRun;
  /** Words may follow the name (`/compact keep the API notes`). */
  takesWords: boolean;
  /**
   * A sent command whose turn is about the chat, not an answer: the chat shows
   * it as one quiet line (`doing` while it runs, `done` after) instead of your
   * message, with what the agent said back under it.
   */
  quiet?: { doing: string; done: string };
}

const USAGE: AgentBuiltin = {
  name: "usage",
  aliases: ["cost"],
  hint: "Usage: tokens and cost of this chat so far",
  runs: "usage",
  takesWords: false,
};

const CONTEXT: AgentBuiltin = {
  name: "context",
  hint: "Context: how full the chat's context is",
  runs: "context",
  takesWords: false,
};

const MODEL: AgentBuiltin = {
  name: "model",
  hint: "Model: pick the model for this chat",
  runs: "model",
  takesWords: false,
};

const EFFORT: AgentBuiltin = {
  name: "effort",
  hint: "Effort: pick how hard the agent thinks",
  runs: "effort",
  takesWords: false,
};

const BUILTINS: Readonly<Record<string, readonly AgentBuiltin[]>> = {
  claude: [
    {
      name: "compact",
      hint: "Compact: shrink the chat so far to free context",
      runs: "agent",
      takesWords: true,
      quiet: { doing: "Compacting the chat", done: "Compacted the chat" },
    },
    {
      name: "init",
      hint: "Init: write a CLAUDE.md that explains this project",
      runs: "agent",
      takesWords: false,
    },
    {
      name: "code-review",
      aliases: ["review"],
      hint: "Code review: check the current changes for bugs",
      runs: "agent",
      takesWords: true,
    },
    CONTEXT,
    USAGE,
    MODEL,
    EFFORT,
  ],
  codex: [CONTEXT, USAGE, MODEL, EFFORT],
  // `copilot --prompt` sends a message to the model as it is: its built-in slash
  // commands run only in the interactive app (a `/name` in prompt mode is expanded only
  // when it names a skill). Usage, context and the plan's monthly quotas come from its
  // `session.usage_record` and `model.model_call_success` events; `--reasoning-effort`
  // takes an effort level.
  copilot: [CONTEXT, USAGE, MODEL, EFFORT],
  // `gemini --prompt` runs a built-in only when it returns a prompt (`handleSlashCommand`
  // in Gemini CLI's non-interactive mode, 0.72.1): `/init` does when the folder has no
  // GEMINI.md yet; with one, Gemini stops with an error. `/compress` only starts in the
  // background and then sends its own name to the model, so it is left out. Usage and
  // context come from the chat file's `tokens`.
  gemini: [
    {
      name: "init",
      hint: "Init: write a GEMINI.md that explains this project (when there is none)",
      runs: "agent",
      takesWords: false,
    },
    CONTEXT,
    USAGE,
    MODEL,
  ],
  // `opencode run` sends the message to the model as it is (its commands go by
  // `--command`, which Harbor does not pass). Usage and context come from its database;
  // the window is not there, so `/context` gives the count alone.
  opencode: [CONTEXT, USAGE, MODEL],
  // `cursor-agent -p` runs no slash command (they live in its interactive app), and its
  // transcripts record no tokens, so only the model picker.
  cursor: [MODEL],
  // `agy -p` runs its own slash commands as it does in its app (`/usage` answers with a
  // `command_result`, 1.5.32), so its built-ins are sent. Its `/schedule` needs the app
  // left running and is left out. How full the context is comes from its chat replay
  // (`usage_update`); it records no tokens, so no `/usage`.
  antigravity: [
    {
      name: "goal",
      hint: "Goal: keep working until the goal is fully done",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "plan",
      hint: "Plan: plan carefully before doing the task",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "compact",
      hint: "Compact: shrink the chat so far to free context",
      runs: "agent",
      takesWords: false,
      quiet: { doing: "Compacting the chat", done: "Compacted the chat" },
    },
    {
      name: "grill-me",
      hint: "Grill me: questions until you agree on a plan",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "learn",
      hint: "Learn: keep what worked or was corrected as skills or rules",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "browser",
      hint: "Browser: a browser agent for a web task",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "teamwork",
      hint: "Teamwork: a team of agents for a large project",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "boost",
      hint: "Boost: Antigravity's multi-agent orchestrator for a hard task",
      runs: "agent",
      takesWords: true,
    },
    {
      name: "swarm",
      hint: "Swarm: several agents on one task at once (uses a lot of quota)",
      runs: "agent",
      takesWords: true,
    },
    CONTEXT,
    MODEL,
  ],
};

/** The built-in commands Harbor offers for an agent, in menu order; none for an agent it has not checked. */
export function builtinsFor(vendor: string | null): readonly AgentBuiltin[] {
  return vendor ? (BUILTINS[vendor] ?? []) : [];
}

/** A sent message that is one of the agent's built-ins: the command and the words after it. */
export interface BuiltinUse {
  command: AgentBuiltin;
  words: string;
}

/**
 * The built-in a message starts with, for this agent, or null. A name only
 * counts as the whole first word, and a command that takes no words does not
 * count with words after it (that goes to the agent as typed).
 */
export function builtinUse(
  vendor: string | null,
  text: string,
): BuiltinUse | null {
  const match = /^\/([A-Za-z][\w:-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const name = (match[1] ?? "").toLowerCase();
  const words = (match[2] ?? "").trim();
  const command = builtinsFor(vendor).find(
    (each) => each.name === name || (each.aliases ?? []).includes(name),
  );
  if (!command) return null;
  if (words !== "" && !command.takesWords) return null;
  return { command, words };
}

/**
 * Harbor's own answer to `/usage` or `/context`, from the chat's usage as
 * Harbor read it from the transcript. Says so plainly when there is none yet.
 * On the person's plan it gives no dollar figure (a list-price estimate is not
 * money spent) but the plan's limits when known; with billing unknown the
 * figure is named as the API price equivalent it is.
 */
export function usageAnswer(
  runs: "usage" | "context",
  usage: ThreadUsage | null | undefined,
  now: number = Date.now(),
): string {
  if (runs === "context") {
    const context = usage?.context ?? null;
    if (!context)
      return "No context reading yet: it shows after the agent's next answer.";
    const label = contextLabel(context);
    return label
      ? `Context: ${label} in use.`
      : `Context: ${tokensLabel(context.used)} in use (the model's window is not known).`;
  }
  if (!usage) return "No usage yet: it shows after the agent's first answer.";
  const used = `This chat used ${usageTokensLabel(usage)}`;
  if (usage.billing === "subscription") {
    const limits = currentLimits(usage, now).map(
      (limit) => ` ${limit.label}: ${limitValue(limit, now)}.`,
    );
    return `${used}, on your plan: not billed per token.${limits.join("")}`;
  }
  const cost = costLabel(usage.estimatedCostUsd);
  if (!cost) return `${used}.`;
  return usage.billing === "api"
    ? `${used}, ${cost} at API prices (an estimate).`
    : `${used}. API price equivalent: ${cost}, not money spent if the agent runs on a plan.`;
}

/** The quiet line a sent message shows instead of a bubble, or null for one shown as typed. */
export function quietCommand(
  vendor: string | null,
  text: string,
): AgentBuiltin["quiet"] | null {
  const use = builtinUse(vendor, text);
  return use?.command.runs === "agent" ? (use.command.quiet ?? null) : null;
}
