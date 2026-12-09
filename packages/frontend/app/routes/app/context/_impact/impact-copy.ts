// The words and choices on the Impact Overview, kept pure so the rules about
// what to show (and what never to claim) are tested apart from the layout.

import type {
  AgentVendor,
  Impact,
  ImpactHighlight,
  MetricValue,
} from "@/lib/api/impact";

export const IMPACT_WINDOWS = [
  { key: "7", label: "7 days" },
  { key: "30", label: "30 days" },
  { key: "90", label: "90 days" },
] as const;
export const DEFAULT_IMPACT_WINDOW = 30;

export function parseImpactWindow(raw: string | null): number {
  const match = IMPACT_WINDOWS.find((option) => option.key === raw);
  return match ? Number(match.key) : DEFAULT_IMPACT_WINDOW;
}

const VENDOR_NAMES: Record<AgentVendor, string> = {
  claude: "Claude Code",
  cursor: "Cursor",
  codex: "Codex",
  copilot: "Copilot",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  unknown: "an agent",
};

export function vendorName(vendor: AgentVendor): string {
  return VENDOR_NAMES[vendor];
}

/** "Claude Code and Cursor", "Claude Code, Cursor and Codex". */
export function vendorList(vendors: readonly AgentVendor[]): string {
  const names = vendors.filter((v) => v !== "unknown").map(vendorName);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

export type MetricKey =
  | "sessionsHelped"
  | "delivered"
  | "reused"
  | "longTermRecalled"
  | "agentReportedUsed"
  | "usedAcrossAgents"
  | "prsReviewed"
  | "findingsShown"
  | "markedHelpful"
  | "reposCovered"
  | "prsAllTime";

export interface MetricTile {
  key: MetricKey;
  label: string;
  value: number;
  /** The earlier window's count, or null for a count with no window (all time). */
  previous: number | null;
  /** One line under the number: what it counts, in plain words. */
  caption: string;
  /** The full definition, for the info popover. */
  info: string;
  /** Daily counts across the window, drawn as a running total that ends on `value`. */
  daily?: readonly number[];
}

export function tile(
  key: MetricKey,
  metric: MetricValue,
  label: string,
  caption: string,
  info: string,
  daily?: readonly number[],
): MetricTile {
  return {
    key,
    label,
    value: metric.value,
    previous: metric.previous,
    caption,
    info,
    daily,
  };
}

const MAX_TILES = 4;
const MIN_TILES = 2;

/**
 * Lead with what happened. Candidates come in order of how much they say about
 * Harbor's work; a zero gives its place to the next one that has a count, so
 * the row never spends a tile saying nothing happened. Zeros fill in only when
 * fewer than two have anything.
 */
export function pickTiles(candidates: readonly MetricTile[]): MetricTile[] {
  const counted = candidates.filter((t) => t.value > 0).slice(0, MAX_TILES);
  if (counted.length >= MIN_TILES) return counted;
  const zeros = candidates.filter((t) => t.value === 0);
  return [...counted, ...zeros].slice(0, MIN_TILES);
}

/**
 * The numbers that lead, picked by what the workspace actually has. A tile
 * for a feature the workspace does not use is never rendered.
 */
export function leadTiles(impact: Impact): MetricTile[] {
  const { features } = impact;
  return features.memory ? pickTiles(memoryTiles(impact)) : [];
}

function memoryTiles(impact: Impact): MetricTile[] {
  const { metrics, features, series } = impact;
  const tiles: MetricTile[] = [
    tile(
      "sessionsHelped",
      metrics.sessionsHelped,
      "Sessions helped",
      `${plural(metrics.delivered.value, "rule", "rules")} sent in`,
      "Agent sessions Harbor sent at least one of your rules into. A rule sent many times in one session counts once.",
      series.map((p) => p.newSessions),
    ),
    tile(
      "reused",
      metrics.reused,
      "Reused across sessions",
      "rules that reached a new session again",
      "A rule counts here each time it reaches a session after the first one it reached. Rules that are sent to every session by design are left out.",
      series.map((p) => p.reused),
    ),
  ];
  if (features.vendors.length > 1) {
    tiles.push(
      tile(
        "usedAcrossAgents",
        metrics.usedAcrossAgents,
        "Used across agents",
        `rules sent to ${vendorList(features.vendors)}`,
        "Rules sent to sessions in two or more different agents in this window. Same-agent reuse is not counted here.",
      ),
    );
  }
  tiles.push(
    tile(
      "longTermRecalled",
      metrics.longTermRecalled,
      "Long-term recall",
      metrics.oldestRecallDays !== null
        ? `rules 14+ days old · oldest ${plural(metrics.oldestRecallDays, "day", "days")}`
        : "rules at least 14 days old",
      "Rules that were at least 14 days old when Harbor sent them into a session: things you would otherwise have had to remember and explain again.",
    ),
    tile(
      "agentReportedUsed",
      metrics.agentReportedUsed,
      "Agent said it used",
      "agent-reported, checked against what was sent",
      "Rules an agent named in its harbor-applied sign-off. Harbor only accepts a rule it actually sent to that session, but the claim is still the agent's own.",
    ),
    tile(
      "delivered",
      metrics.delivered,
      "Rules sent",
      "into your agents' sessions",
      "Rules Harbor sent into agent sessions in this window, each rule counted once per session.",
      series.map((p) => p.delivered),
    ),
  );
  return tiles;
}

/** The next longer window to suggest from a quiet one, or null at the longest. */
export function longerWindow(windowDays: number): number | null {
  const next = IMPACT_WINDOWS.map((option) => Number(option.key)).find(
    (days) => days > windowDays,
  );
  return next ?? null;
}

/** Running total of daily counts: [1, 0, 2] becomes [1, 1, 3]. */
export function runningTotal(daily: readonly number[]): number[] {
  let sum = 0;
  return daily.map((count) => (sum += count));
}

/**
 * Where a running-total chart should start: one day before the first count,
 * so the line climbs across the card instead of lying flat for weeks before
 * anything happened. Null when there is nothing to draw.
 */
export function firstActiveIndex(
  ...dailies: readonly (readonly number[])[]
): number | null {
  const length = Math.max(0, ...dailies.map((d) => d.length));
  for (let i = 0; i < length; i += 1) {
    if (dailies.some((d) => (d[i] ?? 0) > 0)) return Math.max(0, i - 1);
  }
  return null;
}

export type ChangeDirection = "up" | "flat";

export interface PreviousLine {
  direction: ChangeDirection;
  /** "Up from 348 in the 30 days before". */
  text: string;
}

/**
 * The comparison with the earlier window, said only when it is good news:
 * growth, a first window, or holding steady. A smaller count than before
 * gets no line at all; the running total beside it still climbs, and a dip
 * after one busy week is not a story worth leading with.
 */
export function previousLine(
  value: number,
  previous: number | null,
  windowDays: number,
): PreviousLine | null {
  if (previous === null || value === 0) return null;
  if (previous === 0) {
    return { direction: "up", text: `New in the last ${windowDays} days` };
  }
  if (value > previous) {
    const pct = Math.round(((value - previous) / previous) * 100);
    return {
      direction: "up",
      text:
        pct >= 10
          ? `Up ${pct}% on the ${windowDays} days before`
          : `Up from ${previous.toLocaleString()} the ${windowDays} days before`,
    };
  }
  if (value === previous) {
    return {
      direction: "flat",
      text: `Steady with the ${windowDays} days before`,
    };
  }
  return null;
}

export function daysAgoLabel(iso: string, now: Date = new Date()): string {
  const days = Math.floor(
    (now.getTime() - new Date(iso).getTime()) / 86_400_000,
  );
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

/** "Oct 15", or "Oct 15, 2025" when it is not this year, so a journey never reads backwards. */
export function shortDate(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

export const HIGHLIGHT_TITLE: Record<ImpactHighlight["kind"], string> = {
  cited_long_term: "An old rule your agent used",
  cross_agent: "One rule, several agents",
  long_term: "A rule that keeps coming back",
  most_reused: "Your most reused rule",
};

/** The facts under the biggest win, each one a thing the server counted. */
export function highlightFacts(
  highlight: ImpactHighlight,
  now: Date = new Date(),
): string[] {
  // Age and session count are the card's two big numbers; these are the rest.
  const facts: string[] = [];
  const agents = vendorList(highlight.vendors);
  if (agents) facts.push(agents);
  if (highlight.cited) facts.push("Agent said it used it");
  facts.push(`Last sent ${daysAgoLabel(highlight.lastAt, now)}`);
  return facts;
}

export function originLabel(origin: string | null): string {
  switch (origin) {
    case "EXTRACTED":
      return "Learned from your work";
    case "IMPORTED":
      return "Imported from a doc";
    case "CORRECTION":
      return "Saved from a correction";
    case "MANUAL":
      return "Saved by hand";
    default:
      return "Saved";
  }
}

export type ImpactStage =
  | "no_activity"
  | "rules_no_delivery"
  | "quiet_window"
  | "delivered_no_reuse"
  | "reusing";

/** Where a memory workspace is on the way to its first reuse, for the early states. */
export function memoryStage(impact: Impact): ImpactStage {
  const { metrics, features } = impact;
  if (!features.memory) return "no_activity";
  if (metrics.delivered.value === 0 && metrics.delivered.previous === 0) {
    return features.rules > 0 ? "rules_no_delivery" : "no_activity";
  }
  // Sent before but not in this window: a quiet stretch, not a new workspace.
  if (metrics.delivered.value === 0) return "quiet_window";
  // "Your first reuse" only when there was none in the earlier window either;
  // otherwise it is a slow window and each section says so itself.
  if (metrics.reused.value === 0 && metrics.reused.previous === 0) {
    return "delivered_no_reuse";
  }
  return "reusing";
}
