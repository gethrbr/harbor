/**
 * The limit relay, the parts with no React: when an agent runs out of its
 * plan's usage mid-chat, the chat moves to the next agent in the person's
 * order (Settings, Chats), carrying the chat the way a switch does, and the
 * new agent is told to carry on from the same step.
 *
 * Before another agent, the same agent's other account: a person with a work
 * and a personal plan keeps the chat on the same agent, only the account
 * changes (`agent-accounts.ts`).
 *
 * Also the meter's figures (the open agent's fullest window) and the warning
 * that shows once per chat when that window passes 90%.
 */
import { AGENTS } from "../model";
import { accountsOf, DEFAULT_ACCOUNT, planKey } from "./agent-accounts";
import {
  type AgentAccount,
  agentName,
  type PlanLimit,
  type RunLimit,
} from "./model";
import type { CarriedSummary, SwitchedMessage } from "./switches";

/** From this percent of a window the chat warns, once. */
export const LIMIT_ALERT_PERCENT = 90;

/** The window that is fullest now, or null with none. */
export function fullestLimit(limits: readonly PlanLimit[]): PlanLimit | null {
  let fullest: PlanLimit | null = null;
  for (const limit of limits) {
    if (!fullest || limit.usedPercent > fullest.usedPercent) fullest = limit;
  }
  return fullest;
}

/**
 * A window's name as short as the meter can say it: "5-hour limit" is "5h",
 * "Weekly limit" is "Week", "30-day limit" is "30d". Anything else drops " limit".
 */
export function shortLabel(label: string): string {
  const hours = /^(\d+)-hour limit$/.exec(label);
  if (hours) return `${hours[1]}h`;
  const days = /^(\d+)-day limit$/.exec(label);
  if (days) return `${days[1]}d`;
  if (/^weekly limit$/i.test(label)) return "Week";
  return label.replace(/ limit$/i, "");
}

/** A window's length in minutes: as the agent said it, else read from its name; null when neither says. */
function minutesOf(limit: PlanLimit): number | null {
  if (limit.windowMinutes !== null) return limit.windowMinutes;
  const hours = /^(\d+)-hour limit$/.exec(limit.label);
  if (hours) return Number(hours[1]) * 60;
  const days = /^(\d+)-day limit$/.exec(limit.label);
  if (days) return Number(days[1]) * 24 * 60;
  if (/^daily limit$/i.test(limit.label)) return 24 * 60;
  if (/^weekly limit$/i.test(limit.label)) return 7 * 24 * 60;
  return null;
}

/** The windows shortest first ("5h" before "Week"); one with no known length goes last. */
export function shortestFirst(limits: readonly PlanLimit[]): PlanLimit[] {
  const length = (limit: PlanLimit): number =>
    minutesOf(limit) ?? Number.POSITIVE_INFINITY;
  return [...limits].sort((a, b) => length(a) - length(b));
}

/** A whole percent, never past 100 or under 0. */
export function percentOf(limit: PlanLimit): number {
  return Math.min(100, Math.max(0, Math.round(limit.usedPercent)));
}

/** "4:40 PM" within a day, "Thu" further out. */
export function clockOf(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  if (at.getTime() - now < 24 * 60 * 60 * 1000) {
    return at.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
  }
  return at.toLocaleDateString("en-US", { weekday: "short" });
}

/** True when a window of these is used up and has not reset yet. */
export function isOut(
  limits: readonly PlanLimit[] | undefined,
  now: number = Date.now(),
): boolean {
  return (limits ?? []).some(
    (limit) =>
      limit.usedPercent >= 100 &&
      (limit.resetsAt === null || Date.parse(limit.resetsAt) > now),
  );
}

/**
 * The agent a chat moves to when `limited` ran out: the first in `order`
 * that is installed, is not the one that ran out, and is not known to be
 * out itself. Null when none is.
 */
export function relayChoice(input: {
  limited: string;
  order: readonly string[];
  installed: readonly string[];
  /** The newest windows known per agent. */
  readings: ReadonlyMap<string, readonly PlanLimit[]>;
  now?: number;
}): string | null {
  const now = input.now ?? Date.now();
  return (
    input.order.find(
      (vendor) =>
        vendor !== input.limited &&
        input.installed.includes(vendor) &&
        !isOut(input.readings.get(vendor), now),
    ) ?? null
  );
}

/**
 * The account a chat moves to when the account it ran on is out: the same
 * agent's first other account that is not known to be out itself. Null when
 * the agent has no other account, or every other one is out.
 */
export function accountRelayChoice(input: {
  vendor: string;
  /** The account that ran out; the default one when absent. */
  account?: string;
  accounts: readonly AgentAccount[];
  /** The newest windows known, by `planKey`. */
  readings: ReadonlyMap<string, readonly PlanLimit[]>;
  now?: number;
}): AgentAccount | null {
  const now = input.now ?? Date.now();
  const from = input.account ?? DEFAULT_ACCOUNT;
  return (
    accountsOf(input.vendor, input.accounts).find(
      (each) =>
        each.id !== from &&
        !isOut(input.readings.get(planKey(input.vendor, each.id)), now),
    ) ?? null
  );
}

/** `text` matched as written inside a RegExp: every special character escaped. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ACCOUNT_START =
  "Continue where you stopped. This chat moved to your other ";
const ACCOUNT_WORDS = new RegExp(
  `^${literal(ACCOUNT_START)}(.+?) account \\((.+)\\) because (.+) (hit|is close to) its (.+)\\.$`,
);

/**
 * The message the same agent gets on its other account. `early`: moved
 * before the account ran out ("Move it now" at 90%).
 */
export function accountRelayWords(
  limit: RunLimit,
  to: string,
  from: string,
  early = false,
): string {
  const window = hitWords(limit.label).replace(/^hit its /, "");
  const verb = early ? "is close to" : "hit";
  return `${ACCOUNT_START}${agentName(limit.vendor)} account (${to}) because ${from} ${verb} its ${window}.`;
}

/** What an account move's message says. */
export interface AccountMove {
  readonly vendor: string;
  /** The account the chat moved to, by name. */
  readonly to: string;
  /** The account that ran out, by name. */
  readonly from: string;
  readonly window: string;
  readonly early: boolean;
}

/** An account move's message read back, or null for any other words. */
export function accountMoveFrom(words: string): AccountMove | null {
  const match = ACCOUNT_WORDS.exec(words.trim());
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) {
    return null;
  }
  const agent = Object.values(AGENTS).find((each) => each.name === match[1]);
  return {
    vendor: agent ? agent.id : match[1],
    to: match[2],
    from: match[3],
    window: match[5],
    early: match[4] !== "hit",
  };
}

/** "3:02 PM · Moved to your other Claude Code account (Work). Default hit its 5-hour limit." */
export function accountMoveLine(move: AccountMove, at: string | null): string {
  const verb = move.early ? "was close to" : "hit";
  const what = `Moved to your other ${agentName(move.vendor)} account (${move.to}). ${move.from} ${verb} its ${move.window}.`;
  if (!at || Number.isNaN(Date.parse(at))) return what;
  const clock = new Date(at).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  return `${clock} · ${what}`;
}

/** "hit its 5-hour limit", or "hit its usage limit" when the window is not known. */
function hitWords(label: string | undefined): string {
  return `hit its ${(label ?? "usage limit").replace(/^Weekly/, "weekly")}`;
}

const RELAY_START = "Continue where you stopped. You were taking over from ";
const RELAY_WORDS = new RegExp(
  `^${literal(RELAY_START)}(.+?), which (hit|is close to) its (.+)\\.$`,
);

/**
 * The message the next agent gets after the carried chat. `early`: moved
 * before the agent ran out ("Move it now" at 90%).
 */
export function relayWords(limit: RunLimit, early = false): string {
  const name = agentName(limit.vendor);
  if (!early) return `${RELAY_START}${name}, which ${hitWords(limit.label)}.`;
  const window = hitWords(limit.label).replace(/^hit its /, "");
  return `${RELAY_START}${name}, which is close to its ${window}.`;
}

/** What a relay's message says: the agent that ran out, and its window. */
export interface RelayFrom {
  readonly vendor: string;
  /** "5-hour limit", "weekly limit", "usage limit". */
  readonly window: string;
  /** Moved before it ran out. */
  readonly early: boolean;
}

/** A relay's message read back, or null for any other words. */
export function relayFrom(words: string): RelayFrom | null {
  const match = RELAY_WORDS.exec(words.trim());
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const name = match[1];
  const agent = Object.values(AGENTS).find((each) => each.name === name);
  return {
    vendor: agent ? agent.id : name,
    window: match[3],
    early: match[2] !== "hit",
  };
}

/** "3:02 PM · Claude Code hit its 5-hour limit", over the relay card. */
export function limitHitLine(from: RelayFrom, at: string | null): string {
  const verb = from.early ? "was close to" : "hit";
  const what = `${agentName(from.vendor)} ${verb} its ${from.window}`;
  if (!at || Number.isNaN(Date.parse(at))) return what;
  const clock = new Date(at).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  return `${clock} · ${what}`;
}

const WARNED_KEY = "harbor.threads.limit-warned";
/** Chats remembered; the oldest go first past this. */
const WARNED_MAX = 200;

function readWarned(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(WARNED_KEY) ?? "{}",
    );
    if (typeof parsed !== "object" || parsed === null) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/** The window a warning was for: its reset, so a new window may warn again. */
function windowKey(limit: PlanLimit): string {
  return `${limit.label}|${limit.resetsAt ?? ""}`;
}

/** True when this chat should warn about `limit` now: 90% or more, and not warned for this window. */
export function shouldWarn(threadId: string, limit: PlanLimit | null): boolean {
  if (!limit) return false;
  const used = limit.usedPercent;
  if (used < LIMIT_ALERT_PERCENT || used >= 100) return false;
  return readWarned()[threadId] !== windowKey(limit);
}

/** The chat warned about this window: it says nothing more until a new one. */
export function markWarned(threadId: string, limit: PlanLimit): void {
  const warned = readWarned();
  delete warned[threadId];
  warned[threadId] = windowKey(limit);
  const kept = Object.entries(warned).slice(-WARNED_MAX);
  try {
    window.localStorage.setItem(
      WARNED_KEY,
      JSON.stringify(Object.fromEntries(kept)),
    );
  } catch {
    // Storage full or off: the warning may show once more after a reload.
  }
}

/** One row of what a relay carried: "The chat", "all 23 messages". */
export interface CarriedRow {
  readonly label: string;
  readonly value: string;
}

function plural(n: number, one: string): string {
  return `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
}

/** The chat part of what was carried, in words. */
function chatWords(switched: SwitchedMessage, summary: CarriedSummary): string {
  if (switched.kind === "back") {
    return summary.messages === 0
      ? "nothing new was said"
      : `${plural(summary.messages, "message")} since it left`;
  }
  if (summary.messages === 0) return "nothing was said yet";
  if (switched.leftOut > 0) {
    return `your first message and the last ${plural(summary.messages - 1, "message")}`;
  }
  return summary.messages === 1
    ? "the 1 message"
    : `all ${plural(summary.messages, "message")}`;
}

/** The files named, the first three by name. */
function filesWords(files: readonly string[]): string {
  // Two paths to one file name read as one: "receipt.tsx" once.
  const names = [
    ...new Set(files.map((path) => path.split("/").pop() ?? path)),
  ];
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** What a relay carried, row by row, read from the message it sent. */
export function carriedRows(
  switched: SwitchedMessage,
  summary: CarriedSummary,
): CarriedRow[] {
  return [
    { label: "The chat", value: chatWords(switched, summary) },
    ...(switched.rules > 0
      ? [{ label: "Rules carried", value: String(switched.rules) }]
      : []),
    ...(summary.files.length > 0
      ? [{ label: "Files named", value: filesWords(summary.files) }]
      : []),
  ];
}
