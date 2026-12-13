/**
 * What each agent's CLI can be asked from the box, beyond its model: a plan
 * mode, and how hard it thinks. Mirrors desktop `thread-runs.ts` and
 * `runners/`, where each flag is named from the agent's own `--help`.
 *
 * Plan: Claude Code, Cursor, Gemini CLI and OpenCode have a plan mode of their
 * own; Codex and Copilot run read-only with a line asking for a plan.
 * Effort: Claude Code (`--effort`), Codex (`model_reasoning_effort`) and
 * Copilot (`--reasoning-effort`). The other three take no level.
 */
import type { RunEffort, RunMode } from "./model";

const PLANNERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
]);

export const EFFORTS: readonly RunEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * The levels each agent's CLI takes, from each CLI itself (2026-12-13):
 * - Claude Code: `claude --help` lists low, medium, high, xhigh, max.
 * - Codex: every model `codex debug models` lists takes low to max.
 * - Copilot: `--reasoning-effort` says "supported levels depend on the model"
 *   and lists none per model, so it gets the three every model takes.
 * - Cursor sets effort only inside some model names (`model[effort=high]`);
 *   Gemini CLI has no level; OpenCode only per-model variants. None here.
 */
const LEVELS: Readonly<Record<string, readonly RunEffort[]>> = {
  claude: EFFORTS,
  codex: EFFORTS,
  copilot: ["low", "medium", "high"],
};

/** The effort levels this agent takes; none for one whose CLI takes no level. */
export function effortsFor(
  vendor: string | null | undefined,
): readonly RunEffort[] {
  return vendor ? (LEVELS[vendor] ?? []) : [];
}

/** The agent can be run in plan mode from Harbor. */
export function canPlan(vendor: string | null | undefined): boolean {
  return vendor !== null && vendor !== undefined && PLANNERS.has(vendor);
}

/** The agent's CLI takes an effort level. */
export function takesEffort(vendor: string | null | undefined): boolean {
  return effortsFor(vendor).length > 0;
}

/** The mode a run goes with: plan falls back to Look only on an agent that cannot plan. */
export function runModeFor(mode: RunMode, vendor: string | null): RunMode {
  return mode === "plan" && !canPlan(vendor) ? "ask" : mode;
}

/** The effort a run goes with: none for an agent whose CLI takes no level. */
export function runEffortFor(
  effort: RunEffort | null,
  vendor: string | null,
): RunEffort | null {
  return effort !== null && effortsFor(vendor).includes(effort) ? effort : null;
}

const EFFORT_KEY = "harbor.threads.effort";

export function isEffort(value: unknown): value is RunEffort {
  return (EFFORTS as readonly unknown[]).includes(value);
}

/** The effort last picked for each agent on this computer. */
export function readEfforts(): Record<string, RunEffort> {
  if (typeof window === "undefined") return {};
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(EFFORT_KEY) ?? "{}",
    );
    if (typeof parsed !== "object" || parsed === null) return {};
    const kept: Record<string, RunEffort> = {};
    for (const [vendor, value] of Object.entries(parsed)) {
      if (isEffort(value) && effortsFor(vendor).includes(value)) {
        kept[vendor] = value;
      }
    }
    return kept;
  } catch {
    return {};
  }
}

/** Keep (or with null, forget) one agent's effort. */
export function writeEffort(
  vendor: string,
  effort: RunEffort | null,
): Record<string, RunEffort> {
  const next = { ...readEfforts() };
  if (effort === null) delete next[vendor];
  else next[vendor] = effort;
  window.localStorage.setItem(EFFORT_KEY, JSON.stringify(next));
  return next;
}

const CHAT_EFFORT_KEY = "harbor.threads.chatEffort";

/** The most chats whose effort is kept; the oldest picks go first past this. */
export const CHAT_EFFORT_LIMIT = 500;

/**
 * The effort picked in each chat on this computer, by chat id. A chat keeps its
 * own: picking High in one leaves the others as they were. A chat not here runs
 * on its agent's own setting.
 */
export function readChatEfforts(): Record<string, RunEffort> {
  if (typeof window === "undefined") return {};
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(CHAT_EFFORT_KEY) ?? "{}",
    );
    if (typeof parsed !== "object" || parsed === null) return {};
    const kept: Record<string, RunEffort> = {};
    for (const [chatId, value] of Object.entries(parsed)) {
      if (isEffort(value)) kept[chatId] = value;
    }
    return kept;
  } catch {
    return {};
  }
}

/** Keep (or with null, forget) one chat's effort. */
export function writeChatEffort(
  chatId: string,
  effort: RunEffort | null,
): Record<string, RunEffort> {
  const next = { ...readChatEfforts() };
  delete next[chatId];
  // Kept in the order picked: the newest pick last, the oldest go first.
  if (effort !== null) next[chatId] = effort;
  const ids = Object.keys(next);
  for (const old of ids.slice(0, Math.max(0, ids.length - CHAT_EFFORT_LIMIT))) {
    delete next[old];
  }
  try {
    window.localStorage.setItem(CHAT_EFFORT_KEY, JSON.stringify(next));
  } catch {
    // A full or blocked storage only costs the pick after a restart.
  }
  return next;
}
