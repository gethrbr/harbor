// Antigravity's plan limits, for the Limits view: `agy usage --json` (agy 1.5.31).
//
// Antigravity's runs carry no limit lines (runners/antigravity.ts), but `agy usage` asks
// Google for the account's quota. Its `--json` answer keeps the table in
// `command.data.groups[]`: each group of models (`name` "Gemini Models", "Claude and GPT
// models") shares a weekly and a 5-hour limit, as `buckets[]` with `window` ("weekly" or
// "5h"), `remaining_fraction` (0 to 1) and `reset_time` (ISO, absent while the window
// is untouched). Read on asking, at most once a minute.

import type { AgentPlanUsage, PlanLimit } from "./bridge.js";
import { type ListRunner, runListing } from "./agent-catalog.js";
import { binaryOnPath } from "./thread-runs.js";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Each window agy names, in the order the Limits view lists them (as Claude Code's). */
const WINDOWS: Readonly<
  Record<string, { label: string; windowMinutes: number; order: number }>
> = {
  "5h": { label: "5-hour limit", windowMinutes: 5 * 60, order: 0 },
  weekly: { label: "Weekly limit", windowMinutes: 7 * 24 * 60, order: 1 },
};

/** How long one `agy usage` answer is kept: it asks Google each time. */
export const ANTIGRAVITY_USAGE_CACHE_MS = 60_000;

/** The longest `agy usage` may take: it starts Antigravity's own server first. */
const USAGE_TIMEOUT_MS = 15_000;

/** "Gemini Models" as "Gemini models": a name, not a heading. */
function groupName(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().replace(/\bModels\b/, "models");
}

interface GroupLimit extends PlanLimit {
  readonly order: number;
}

/** One group's windows, the ones Harbor knows, or none. */
function groupLimits(group: Record<string, unknown>): GroupLimit[] {
  const found: GroupLimit[] = [];
  for (const bucket of Array.isArray(group["buckets"])
    ? group["buckets"]
    : []) {
    if (!isObject(bucket)) continue;
    const window =
      typeof bucket["window"] === "string"
        ? WINDOWS[bucket["window"]]
        : undefined;
    const remaining = bucket["remaining_fraction"];
    if (window === undefined || !finite(remaining)) continue;
    const reset =
      typeof bucket["reset_time"] === "string"
        ? Date.parse(bucket["reset_time"])
        : Number.NaN;
    found.push({
      label: window.label,
      usedPercent: Math.max(0, Math.round((1 - remaining) * 100)),
      windowMinutes: window.windowMinutes,
      resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      order: window.order,
    });
  }
  return found.sort((one, other) => one.order - other.order);
}

/**
 * The limits in `agy usage --json` output, or null when it is not that answer. A group
 * nothing was used from (every window at 0% with no reset) is left out unless no group was
 * used, so the view shows the models the person runs; with more than one group shown,
 * each window names its group ("Weekly limit, Gemini models").
 */
export function antigravityLimitsOf(output: string): PlanLimit[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  const command = isObject(parsed) ? parsed["command"] : null;
  const data = isObject(command) ? command["data"] : null;
  const groups =
    isObject(data) && Array.isArray(data["groups"])
      ? data["groups"].filter(isObject)
      : null;
  if (groups === null) return null;
  const read = groups
    .map((group) => ({
      name: groupName(group["name"]),
      limits: groupLimits(group),
    }))
    .filter((group) => group.limits.length > 0);
  const used = read.filter((group) =>
    group.limits.some(
      (limit) => limit.usedPercent > 0 || limit.resetsAt !== null,
    ),
  );
  const shown = used.length > 0 ? used : read.slice(0, 1);
  const named = shown.length > 1;
  return shown.flatMap((group) =>
    group.limits.map(({ order: _order, ...limit }) => ({
      ...limit,
      label:
        named && group.name !== null
          ? `${limit.label}, ${group.name}`
          : limit.label,
    })),
  );
}

export interface AntigravityUsageOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Where `agy` runs: the home folder, never a repo. */
  readonly cwd: string;
  readonly run?: ListRunner;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly cacheMs?: number;
}

/** Antigravity's plan as `agy usage` says it now, asked at most once per `cacheMs`. */
export class AntigravityUsage {
  private kept: { at: number; answer: Promise<AgentPlanUsage | null> } | null =
    null;
  private readonly run: ListRunner;
  private readonly now: () => number;
  private readonly cacheMs: number;

  constructor(private readonly options: AntigravityUsageOptions) {
    this.run = options.run ?? runListing;
    this.now = options.now ?? Date.now;
    this.cacheMs = options.cacheMs ?? ANTIGRAVITY_USAGE_CACHE_MS;
  }

  /** The reading, or null when agy is not installed, is signed out, or did not answer. Never throws. */
  read(): Promise<AgentPlanUsage | null> {
    const kept = this.kept;
    if (kept !== null && this.now() - kept.at < this.cacheMs)
      return kept.answer;
    const answer = this.ask();
    this.kept = { at: this.now(), answer };
    // A failed ask is not kept: forget only this promise, never a newer ask.
    void answer.then((result) => {
      if (result === null && this.kept?.answer === answer) this.kept = null;
    });
    return answer;
  }

  private async ask(): Promise<AgentPlanUsage | null> {
    const binary = binaryOnPath("agy", this.options.env, this.options.platform);
    if (binary === null) return null;
    const env = { ...this.options.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    const output = await this.run(binary, ["usage", "--json"], {
      env,
      cwd: this.options.cwd,
      timeoutMs: USAGE_TIMEOUT_MS,
    }).catch(() => null);
    const limits = output === null ? null : antigravityLimitsOf(output);
    if (limits === null || limits.length === 0) return null;
    return {
      vendor: "antigravity",
      billing: "subscription",
      limits,
      at: new Date(this.now()).toISOString(),
    };
  }
}
