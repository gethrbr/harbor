/**
 * Settings, Chats: how a new chat starts, what tells you about a run, and
 * whether the box keeps unsent words. Kept on this computer (localStorage),
 * like the box's own last mode, efforts and drafts.
 *
 * Every getter reads the stored value at call time, so a change in Settings
 * is seen by the next chat without a reload, and a test can set the value
 * right before it reads.
 */
import { useCallback, useSyncExternalStore } from "react";

import { canPlan, effortsFor, isEffort } from "./composer-options";
import {
  type RunEffort,
  type RunMode,
  WRITABLE_AGENTS,
  isWritableAgent,
} from "./model";

const KEY = "harbor.threads.prefs";

/**
 * When a notification may show. `hidden`: only while no Harbor window is on
 * screen (minimised, hidden, covered, on another desktop), since a window you
 * can see already shows the chat. `away`: whenever you are in another app.
 * `always`: in Harbor too.
 */
export type NotifyWhen = "hidden" | "away" | "always";

export const NOTIFY_WHEN: readonly NotifyWhen[] = ["hidden", "away", "always"];

function isNotifyWhen(value: unknown): value is NotifyWhen {
  return (NOTIFY_WHEN as readonly unknown[]).includes(value);
}
/**
 * When an agent runs out of its plan's usage mid-chat: `ask` offers the move
 * to the next agent as one click, `auto` moves the chat by itself.
 */
export type RelayMode = "ask" | "auto";

export const RELAY_MODES: readonly RelayMode[] = ["ask", "auto"];

function isRelayMode(value: unknown): value is RelayMode {
  return (RELAY_MODES as readonly unknown[]).includes(value);
}

/**
 * The relay order as kept: every agent Harbor can write to once, in the
 * order kept, with any missing one added at the end in the app's order.
 */
export function relayOrderOf(value: unknown): string[] {
  const kept = Array.isArray(value)
    ? value.filter(
        (each): each is string =>
          typeof each === "string" && isWritableAgent(each),
      )
    : [];
  const order = [...new Set(kept)];
  for (const agent of WRITABLE_AGENTS) {
    if (!order.includes(agent)) order.push(agent);
  }
  return order;
}

/** Sent on this window when a pref changes; other windows hear `storage`. */
const CHANGE_EVENT = "harbor:chat-prefs";

export interface ChatPrefs {
  /** The agent a New chat starts with. */
  defaultAgent: string;
  /** The mode a New chat starts in; null keeps the mode last picked. */
  defaultMode: RunMode | null;
  /** How hard a New chat's agent thinks; null keeps that agent's last pick. */
  defaultEffort: RunEffort | null;
  /** A system notification when an answer finishes. */
  notifyOnFinish: boolean;
  /** A system notification when an answer stops with an error. */
  notifyOnError: boolean;
  /** A system notification when an agent waits for your OK. */
  notifyOnApproval: boolean;
  /** Notifications make a sound (off: they arrive silent). */
  notifySound: boolean;
  /** When a notification may show; see `NotifyWhen`. */
  notifyWhen: NotifyWhen;
  /** The box keeps unsent words per chat. */
  keepDrafts: boolean;
  /** "In a new worktree" starts on for a New chat in a git folder. */
  worktreeByDefault: boolean;
  /** The person's own agent writes each chat's title, once (`ai-titles.ts`). */
  aiTitles: boolean;
  /** The language dictation last listened in (`he-IL`); null until one is picked. */
  dictationLanguage: string | null;
  /** The agents a chat moves to when its agent runs out, first choice first. */
  relayOrder: readonly string[];
  /** Ask before moving the chat, or move it by itself; see `RelayMode`. */
  relayMode: RelayMode;
}

export const DEFAULT_CHAT_PREFS: Readonly<ChatPrefs> = {
  defaultAgent: "claude",
  defaultMode: null,
  defaultEffort: null,
  notifyOnFinish: true,
  notifyOnError: true,
  notifyOnApproval: true,
  notifySound: false,
  notifyWhen: "hidden",
  keepDrafts: true,
  worktreeByDefault: false,
  aiTitles: true,
  dictationLanguage: null,
  relayOrder: relayOrderOf([]),
  relayMode: "ask",
};

const MODES: readonly RunMode[] = ["ask", "plan", "edits", "full"];

function isMode(value: unknown): value is RunMode {
  return (MODES as readonly unknown[]).includes(value);
}

/** One stored field, kept only when it has the right shape. */
function pick<K extends keyof ChatPrefs>(
  stored: Record<string, unknown>,
  key: K,
  valid: (value: unknown) => value is ChatPrefs[K],
): ChatPrefs[K] {
  const value = stored[key];
  return valid(value) ? value : DEFAULT_CHAT_PREFS[key];
}

const isBool = (value: unknown): value is boolean => typeof value === "boolean";

const isLocaleOrNull = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === "string" &&
    /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/.test(value));

/** Every pref; a missing, broken or hand-edited value falls back to its default. */
export function readChatPrefs(): ChatPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_CHAT_PREFS };
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(KEY) ?? "{}",
    );
    if (typeof parsed === "object" && parsed !== null) {
      stored = parsed as Record<string, unknown>;
    }
  } catch {
    // A private window or a hand-edited value: the defaults.
  }
  return {
    defaultAgent: pick(
      stored,
      "defaultAgent",
      (value): value is string =>
        typeof value === "string" && isWritableAgent(value),
    ),
    defaultMode: pick(
      stored,
      "defaultMode",
      (value): value is RunMode | null => value === null || isMode(value),
    ),
    defaultEffort: pick(
      stored,
      "defaultEffort",
      (value): value is RunEffort | null => value === null || isEffort(value),
    ),
    notifyOnFinish: pick(stored, "notifyOnFinish", isBool),
    // One switch used to cover both ends of a run: a person who turned it
    // off keeps errors quiet too until they choose otherwise.
    notifyOnError: isBool(stored.notifyOnError)
      ? stored.notifyOnError
      : pick(stored, "notifyOnFinish", isBool),
    notifyOnApproval: pick(stored, "notifyOnApproval", isBool),
    notifySound: pick(stored, "notifySound", isBool),
    // Was a switch, "Also when Harbor is in front": on keeps showing them always.
    notifyWhen: isNotifyWhen(stored.notifyWhen)
      ? stored.notifyWhen
      : stored.notifyInFront === true
        ? "always"
        : DEFAULT_CHAT_PREFS.notifyWhen,
    keepDrafts: pick(stored, "keepDrafts", isBool),
    worktreeByDefault: pick(stored, "worktreeByDefault", isBool),
    aiTitles: pick(stored, "aiTitles", isBool),
    dictationLanguage: pick(stored, "dictationLanguage", isLocaleOrNull),
    relayOrder: relayOrderOf(stored.relayOrder),
    relayMode: pick(stored, "relayMode", isRelayMode),
  };
}

/** Change some prefs; answers every pref as it now stands. */
export function writeChatPrefs(change: Partial<ChatPrefs>): ChatPrefs {
  const next = { ...readChatPrefs(), ...change };
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or off: the change holds until the page reloads.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
  return next;
}

/** The agent a New chat starts with. */
export function defaultAgent(): string {
  return readChatPrefs().defaultAgent;
}

/**
 * The mode a New chat with `vendor` starts in, or null to keep the mode last
 * picked. Plan first on an agent that cannot plan starts in Look only.
 */
export function defaultMode(vendor: string): RunMode | null {
  const mode = readChatPrefs().defaultMode;
  if (mode === "plan" && !canPlan(vendor)) return "ask";
  return mode;
}

/** The effort a New chat with `vendor` starts on, or null to keep its last pick (or its CLI's own). */
export function defaultEffort(vendor: string): RunEffort | null {
  const effort = readChatPrefs().defaultEffort;
  return effort !== null && effortsFor(vendor).includes(effort) ? effort : null;
}

/** Notify when an answer finishes. */
export function notifyOnFinish(): boolean {
  return readChatPrefs().notifyOnFinish;
}

/** Notify when an answer stops with an error. */
export function notifyOnError(): boolean {
  return readChatPrefs().notifyOnError;
}

/** Notify when an agent waits for your OK. */
export function notifyOnApproval(): boolean {
  return readChatPrefs().notifyOnApproval;
}

/** How a notification shows: with a sound, and also while Harbor is in front. */
export function noticeStyle(): { sound: boolean; when: NotifyWhen } {
  const prefs = readChatPrefs();
  return { sound: prefs.notifySound, when: prefs.notifyWhen };
}

/** The box keeps unsent words per chat. */
export function keepDrafts(): boolean {
  return readChatPrefs().keepDrafts;
}

/** "In a new worktree" starts on for a New chat. Off unless set. */
export function worktreeByDefault(): boolean {
  return readChatPrefs().worktreeByDefault;
}

/**
 * How a New chat starts, from Settings > Chats: its agent (`agent` when it is
 * one Harbor can write to, as "New chat with Codex" asks; else the default),
 * that agent's own model, and the worktree switch. The folder is left to the
 * page: the last one picked stays.
 */
export function newChatDefaults(agent?: string | null): {
  vendor: string;
  model: null;
  worktree: boolean;
  base: null;
} {
  return {
    vendor: agent && isWritableAgent(agent) ? agent : defaultAgent(),
    model: null,
    worktree: worktreeByDefault(),
    base: null,
  };
}

/** The agents a New chat can start with, in the app's order. */
export const DEFAULT_AGENT_CHOICES: readonly string[] = WRITABLE_AGENTS;

/** The last read, by the stored text it came from, so a render sees one object. */
let cached: { raw: string | null; prefs: ChatPrefs } | null = null;
const SERVER_PREFS: ChatPrefs = { ...DEFAULT_CHAT_PREFS };

function storedText(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function snapshot(): ChatPrefs {
  const raw = storedText();
  if (cached?.raw !== raw) cached = { raw, prefs: readChatPrefs() };
  return cached.prefs;
}

function subscribe(onChange: () => void): () => void {
  const fromStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", fromStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", fromStorage);
  };
}

/** The prefs as they stand, kept fresh, and a way to change them. */
export function useChatPrefs(): {
  prefs: ChatPrefs;
  set: (change: Partial<ChatPrefs>) => void;
} {
  const prefs = useSyncExternalStore(subscribe, snapshot, () => SERVER_PREFS);
  const set = useCallback((change: Partial<ChatPrefs>) => {
    writeChatPrefs(change);
  }, []);
  return { prefs, set };
}
