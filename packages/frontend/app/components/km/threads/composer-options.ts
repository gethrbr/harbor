/**
 * What each agent's CLI can be asked from the box, beyond its model: a plan
 * mode, and how hard it thinks. Mirrors desktop `thread-runs.ts` and
 * `runners/`, where each flag is named from the agent's own `--help`.
 *
 * Plan: Claude Code, Cursor, Gemini CLI, OpenCode and Antigravity have a plan
 * mode of their own; Codex and Copilot run read-only with a line asking for a plan.
 * Effort: Claude Code (`--effort`), Codex (`model_reasoning_effort`) and
 * Copilot (`--reasoning-effort`). The others take no level.
 */
import type { AgentCatalogEntry, RunEffort, RunMode } from "./model";

const PLANNERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
  "antigravity",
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
 *   Gemini CLI has no level; OpenCode only per-model variants; Antigravity's
 *   models carry the level in their id (`gemini-4-neon-high`). None here.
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

/**
 * The level an agent runs at when its config sets none, which Harbor then sends,
 * so the box never shows a bare "Effort" or "Default" (Roei, 2026-12-14).
 */
const UNSET_LEVEL: Readonly<Record<string, RunEffort>> = {
  claude: "high",
  codex: "medium",
  copilot: "medium",
};

/** "claude-opus-5-5" as [5, 5], to find the newest id an alias names. */
function versionOf(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number);
}

function newer(a: string, b: string): number {
  const [left, right] = [versionOf(a), versionOf(b)];
  for (let at = 0; at < Math.max(left.length, right.length); at++) {
    const diff = (right[at] ?? -1) - (left[at] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The level the agent's own config sets for this model: the model's own entry
 * (by its id, or the newest id an alias such as `opus` names), else the agent's
 * level. A null model is the agent's default model.
 */
export function configuredEffort(
  model: string | null,
  entry: Pick<AgentCatalogEntry, "defaultModel" | "effort"> | undefined,
): RunEffort | null {
  const setting = entry?.effort;
  if (!setting) return null;
  const name = model ?? entry.defaultModel;
  if (name) {
    const exact = setting.byModel[name];
    if (exact) return exact;
    const alias = new RegExp(`(^|-)${name.replace(/[^a-z0-9]/gi, "")}(-|$)`);
    const named = Object.keys(setting.byModel)
      .filter((id) => alias.test(id))
      .sort(newer)[0];
    if (named) return setting.byModel[named] ?? null;
  }
  return setting.level;
}

/**
 * The level a run goes with and the box shows: the one picked, else the agent's
 * own setting for this model, else the level Harbor sends when it has none.
 * Null only for an agent whose CLI takes no level.
 */
export function shownEffort(
  picked: RunEffort | null,
  vendor: string | null,
  model: string | null,
  entry: Pick<AgentCatalogEntry, "defaultModel" | "effort"> | undefined,
): RunEffort | null {
  const levels = effortsFor(vendor);
  if (levels.length === 0 || !vendor) return null;
  const chosen = runEffortFor(picked, vendor);
  if (chosen) return chosen;
  const own = configuredEffort(model, entry);
  if (own && levels.includes(own)) return own;
  const fallback = UNSET_LEVEL[vendor] ?? levels[0] ?? null;
  return fallback && levels.includes(fallback) ? fallback : (levels[0] ?? null);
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
