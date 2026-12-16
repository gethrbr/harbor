/**
 * Combine: chats picked in the list (Cmd+click) become one new chat on one
 * agent, which is told what happened in each and answers first with one
 * summary of them all (docs/open-source/COMBINE_CHATS_PLAN.md).
 *
 * Harbor carries the chats itself, as a switch does (`switches.ts`): each as
 * text, newest kept, with the folder and branch it ran in and the files it
 * changed, and the rules Harbor learned in them. Nothing is asked of the
 * chats' own agents, so a chat still running, finished or out of its limit
 * combines the same way, and nothing waits.
 *
 * It all goes in the fence (`forks.ts`), so Harbor's capture never learns a
 * correction said in an earlier chat again. Each chat's id is written in the
 * carried text, so the chat's card can open them; which chat a combine became
 * is kept on this computer, like forks and switches, for the "Combined into"
 * line on each chat it took in. The agents' own files are never written.
 */
import { useSyncExternalStore } from "react";

import { carriedFence, splitCarried } from "./forks";
import {
  agentName,
  type AgentThread,
  type ThreadDetail,
  type ThreadMessage,
} from "./model";
import {
  chatRows,
  learnedRules,
  ownWords,
  rulesBlock,
  SEND_LIMIT,
} from "./switches";

export const COMBINES_KEY = "harbor.threads.combines";

/** The most chats one combine takes: past it, each would get too little room to mean anything. */
export const COMBINE_MAX = 6;
/** The least room one chat's messages get: below it the message is too long to send at all. */
const CHAT_ROOM_MIN = 300;
/** The most changed files named for one chat. */
const FILES_MAX = 30;
/** The most characters the files line takes. */
const FILES_LINE_MAX = 600;
/** Room kept for each chat's own lines (its tag, files, the left-out line). */
const CHAT_OVERHEAD = 1_200;
/** How many times what a short chat leaves goes to the chats cut short. */
const GROW_PASSES = 4;
/** Left over below this, a chat would gain too little to be worth another pass. */
const GROW_MIN = 200;

/** The first words of what a combine carried, inside the fence. */
const COMBINE_START = "Harbor combined ";
/** The last line inside the fence: the person's words follow it. */
const CARRIED_LAST_LINE =
  "That is all Harbor carried. My next message follows this block.";

/** One chat as a combine takes it in. */
export interface CombineChat {
  readonly id: string;
  readonly title: string;
  readonly vendor: string;
  readonly cwd: string | null;
  readonly branch: string | null;
  /** Its whole chat, or null when it could not be read (`error` says why). */
  readonly detail: ThreadDetail | null;
  readonly error?: string;
}

/** A chat a combine took in, as its card and the links name it. */
export interface CombineSource {
  readonly id: string;
  readonly title: string;
  readonly vendor: string;
  readonly branch: string | null;
}

/** What a combine carries, before the person's words. */
export interface CombineCarried {
  /** One `<carried_chat>` fence. */
  readonly preface: string;
  /** The words that show as the person's message. */
  readonly text: string;
  readonly rules: number;
}

// ---- which chats can be combined ---------------------------------------------

/** The project a chat belongs to: its repo, else its folder. */
function projectOf(thread: AgentThread): string | null {
  return thread.repo ?? thread.cwd;
}

/**
 * Why these chats cannot be combined, in words for the bar, or null when they
 * can: two or more, at most {@link COMBINE_MAX}, each run in a folder, all in
 * one project.
 */
export function combineProblem(chats: readonly AgentThread[]): string | null {
  if (chats.length < 2) return "Pick two or more chats to combine them.";
  if (chats.length > COMBINE_MAX) {
    return `Combine takes up to ${COMBINE_MAX} chats at once.`;
  }
  if (chats.some((chat) => chat.cwd === null)) {
    return "One of these chats has no folder, so there is nowhere to carry on its work.";
  }
  const projects = new Set(chats.map(projectOf));
  if (projects.size > 1) {
    return "Combine works on chats of one project. These are in more than one.";
  }
  return null;
}

/** The newest chat first: the one the combined chat runs like. */
export function newestFirst(chats: readonly AgentThread[]): AgentThread[] {
  return [...chats].sort(
    (a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0),
  );
}

// ---- what the new agent gets -------------------------------------------------

/** A value safe inside a tag's double quotes, on one line, never ending the tag. */
function attribute(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .trim();
}

/** The words the person's message shows. */
export function combineWords(count: number): string {
  return `Combine these ${count} chats into this one.`;
}

/** The ask inside the fence: the summary first, and nothing changed before the person says so. */
const ASK = [
  "What I need from you first: look at the code and git (git status, and each branch named above), then answer me with one summary of all of these chats together: what is done, what is half done, where they clash (the same file changed in two chats, or opposite choices), and what you would do next.",
  "When they ran on different branches or folders, make merging them your first proposed step, and say which files would conflict.",
  "Do not change files, merge, commit or push until I say so.",
].join(" ");

/** One chat's block: its tag, the files it changed, and its messages within `room`. */
function chatBlock(chat: CombineChat, number: number, room: number): string {
  const tag = [
    `<chat number="${number}"`,
    `id="${attribute(chat.id)}"`,
    `vendor="${attribute(chat.vendor)}"`,
    `agent="${attribute(agentName(chat.vendor))}"`,
    `title="${attribute(chat.title)}"`,
    ...(chat.cwd ? [`folder="${attribute(chat.cwd)}"`] : []),
    ...(chat.branch ? [`branch="${attribute(chat.branch)}"`] : []),
  ].join(" ");
  if (!chat.detail) {
    return [
      `${tag}>`,
      `(Harbor could not read this chat${chat.error ? `: ${chat.error}` : ""}. Look at its folder and branch for its work.)`,
      "</chat>",
    ].join("\n");
  }
  const edited = chat.detail.edited ?? [];
  const named = edited.slice(0, FILES_MAX).join(", ");
  const files =
    edited.length === 0
      ? []
      : [
          `Files it changed: ${
            named.length <= FILES_LINE_MAX
              ? named
              : `${named.slice(0, FILES_LINE_MAX - 3)}...`
          }${
            edited.length > FILES_MAX
              ? ` and ${edited.length - FILES_MAX} more`
              : ""
          }`,
        ];
  const messages = chat.detail.messages as readonly ThreadMessage[];
  let rows = chatRows(messages, chat.vendor, room);
  if (rows.body.length > room) {
    // A small share: each message shorter, so the first, the newest and the
    // line saying what was left out all still fit.
    const each = Math.max(80, Math.floor(room / 2) - 60);
    rows = chatRows(
      messages.map((one) => ({
        ...one,
        text: cutTo(ownWords(one.text).trim(), each),
      })),
      chat.vendor,
      room,
    );
  }
  return [
    `${tag}>`,
    ...files,
    rows.body === "" ? "(Nothing was said in it yet.)" : cutTo(rows.body, room),
    "</chat>",
  ].join("\n\n");
}

/**
 * Words within `room`, cut in the middle: the rows keep the person's first
 * message and the newest one whole, and two long ones can pass a small share.
 */
function cutTo(body: string, room: number): string {
  if (body.length <= room) return body;
  const half = Math.max(0, Math.floor((room - 20) / 2));
  return `${body.slice(0, half)}\n[... cut ...]\n${body.slice(-half)}`;
}

/**
 * The new chat's first message: every chat as text, each in an equal share of
 * what one message may carry, the rules Harbor learned in them, and the ask.
 */
export function combinePreface(chats: readonly CombineChat[]): CombineCarried {
  const text = combineWords(chats.length);
  const learned = chats.flatMap((chat) => learnedRules(chat.detail?.learned));
  const rules = rulesBlock(learned, [], "those chats");
  const build = (rooms: readonly number[]): string =>
    carriedFence(
      [
        `${COMBINE_START}${chats.length} chats from this project into this one, so their work goes on here as one. You were in none of them: below is each chat as text, with the folder and branch it ran in and the files it changed. You did not see their tool calls, files or command output, so check the code and git before relying on anything.`,
        ...chats.map((chat, index) => chatBlock(chat, index + 1, rooms[index])),
        ...(rules.block ? [rules.block] : []),
        ASK,
        CARRIED_LAST_LINE,
      ].join("\n\n"),
    );
  // An equal share each; when long tags or rules still pass what one send
  // takes, every share shrinks until the whole fits (the app refuses more).
  const fits = SEND_LIMIT - text.length - 2;
  let rooms = chats.map(() =>
    Math.max(
      CHAT_ROOM_MIN,
      Math.floor(
        (SEND_LIMIT - text.length - rules.block.length - ASK.length - 1_500) /
          Math.max(1, chats.length),
      ) - CHAT_OVERHEAD,
    ),
  );
  let preface = build(rooms);
  while (preface.length > fits && rooms.some((room) => room > CHAT_ROOM_MIN)) {
    rooms = rooms.map((room) =>
      Math.max(CHAT_ROOM_MIN, Math.floor(room * 0.8)),
    );
    preface = build(rooms);
  }
  // A short chat leaves part of its share unused: it goes to the chats still
  // cut short, a few passes, each kept only when the whole still fits.
  const whole = chats.map(
    (chat, index) => chatBlock(chat, index + 1, Number.MAX_SAFE_INTEGER).length,
  );
  for (let pass = 0; pass < GROW_PASSES; pass += 1) {
    const spare = fits - preface.length;
    const short = chats.flatMap((chat, index) =>
      chatBlock(chat, index + 1, rooms[index]).length < whole[index]
        ? [index]
        : [],
    );
    if (spare < GROW_MIN || short.length === 0) break;
    // A share counts the chat's words only, so its block can pass the spare:
    // what went over is taken back and the pass tried again.
    let more = Math.floor(spare / short.length);
    let grown = rooms;
    let next = preface;
    for (let tries = 0; tries < GROW_PASSES && more >= GROW_MIN; tries += 1) {
      const step = more;
      grown = rooms.map((room, index) =>
        short.includes(index) ? room + step : room,
      );
      next = build(grown);
      if (next.length <= fits) break;
      more -= Math.ceil((next.length - fits) / short.length) + GROW_MIN;
    }
    if (next.length > fits || grown === rooms) break;
    rooms = grown;
    preface = next;
  }
  return { preface, text, rules: rules.count };
}

/** A first message a combine sent, split: the chats it took in and the person's words. */
export interface CombinedMessage {
  readonly chats: readonly CombineSource[];
  readonly rules: number;
  /** Exactly what Harbor put before the person's words. */
  readonly sent: string;
  readonly rest: string;
}

const CHAT_TAG = /^<chat number="\d+" ([^>]*)>$/gm;
const ATTRIBUTE = /(\w+)="([^"]*)"/g;

/** A combine's first message, split, or null for any other message. */
export function splitCombined(text: string): CombinedMessage | null {
  const fenced = splitCarried(text);
  if (!fenced || !fenced.carried.startsWith(COMBINE_START)) return null;
  const chats: CombineSource[] = [];
  for (const tag of fenced.carried.matchAll(CHAT_TAG)) {
    const values = new Map<string, string>();
    for (const [, key, value] of (tag[1] ?? "").matchAll(ATTRIBUTE)) {
      if (key && value !== undefined) values.set(key, value);
    }
    const id = values.get("id");
    if (!id) continue;
    chats.push({
      id,
      title: values.get("title") || "A chat",
      vendor: values.get("vendor") ?? "",
      branch: values.get("branch") ?? null,
    });
  }
  const open = fenced.carried.indexOf("<carried-rules>");
  const close = fenced.carried.indexOf("</carried-rules>");
  const rules =
    open >= 0 && close > open
      ? fenced.carried
          .slice(open, close)
          .split("\n")
          .filter((line) => line.startsWith("- ")).length
      : 0;
  const sent = text.slice(0, text.length - fenced.rest.length).trim();
  return { chats, rules, sent, rest: fenced.rest };
}

/** The combined chat's name in the list: the chats' names, short. */
export function combinedTitle(sources: readonly CombineSource[]): string {
  const names = sources.map((source) => source.title.trim()).filter(Boolean);
  const joined = `Combined: ${names.join(" + ")}`;
  return joined.length <= 80 ? joined : `${joined.slice(0, 77).trimEnd()}...`;
}

// ---- the links, kept on this computer -----------------------------------------

/** A combined chat's link to the chats it took in. */
export interface CombineLink {
  readonly from: readonly CombineSource[];
  readonly at: string;
}

function isSource(value: unknown): value is CombineSource {
  if (typeof value !== "object" || value === null) return false;
  const { id, title, vendor, branch } = value as Record<string, unknown>;
  return (
    typeof id === "string" &&
    id !== "" &&
    typeof title === "string" &&
    typeof vendor === "string" &&
    (branch === null || typeof branch === "string")
  );
}

/** Every combine kept here, by the combined chat's id; anything malformed is left out. */
export function readCombines(): Record<string, CombineLink> {
  if (typeof window === "undefined") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(COMBINES_KEY) ?? "{}");
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const kept: Record<string, CombineLink> = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const { from, at } = value as Record<string, unknown>;
    if (!Array.isArray(from) || typeof at !== "string") continue;
    const sources = from.filter(isSource);
    if (sources.length > 0) kept[id] = { from: sources, at };
  }
  return kept;
}

const watchers = new Set<() => void>();
let cache: { raw: string | null; links: Record<string, CombineLink> } | null =
  null;

function snapshot(): Record<string, CombineLink> {
  const raw =
    typeof window === "undefined"
      ? null
      : window.localStorage.getItem(COMBINES_KEY);
  if (cache?.raw !== raw) cache = { raw, links: readCombines() };
  return cache.links;
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === COMBINES_KEY) watcher();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    watchers.delete(watcher);
    window.removeEventListener("storage", onStorage);
  };
}

const NONE: Record<string, CombineLink> = {};

/** Every combine kept here, kept current as one is made. */
export function useCombines(): Readonly<Record<string, CombineLink>> {
  return useSyncExternalStore(watch, snapshot, () => NONE);
}

/** Keep that chat `id` was combined from `from`. */
export function rememberCombine(
  id: string,
  from: readonly CombineSource[],
  at: string = new Date().toISOString(),
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      COMBINES_KEY,
      JSON.stringify({ ...readCombines(), [id]: { from, at } }),
    );
  } catch {
    // A full or blocked store only loses the link: each chat still stands alone.
  }
  for (const watcher of watchers) watcher();
}

/** The newest combined chat that took chat `id` in, or null. */
export function combinedInto(
  links: Readonly<Record<string, CombineLink>>,
  id: string,
): string | null {
  let newest: { id: string; at: number } | null = null;
  for (const [combined, link] of Object.entries(links)) {
    if (!link.from.some((source) => source.id === id)) continue;
    const at = Date.parse(link.at) || 0;
    if (!newest || at > newest.at) newest = { id: combined, at };
  }
  return newest?.id ?? null;
}

/** Forget every link: for tests. */
export function resetCombines(): void {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(COMBINES_KEY);
  }
  cache = null;
  for (const watcher of watchers) watcher();
}
