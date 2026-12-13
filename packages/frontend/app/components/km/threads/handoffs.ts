/**
 * Harbor's handoffs on the Threads page.
 *
 * A handoff is the note an agent writes when the person asks it to hand off
 * (the hooks' `_handoff.mjs`): the prompt "handoff" asks for it, the Stop hook
 * saves it with the session that wrote it, and "handoff pick" in any agent on
 * the same project loads it. The app sends "handoff pick <id>", so the one the
 * person chose is loaded and never another (`parseHandoffTrigger`).
 *
 * The server keeps who wrote a handoff (`sessionId`) but not which chat picked
 * it up, only the agent and when (`pickedVendor`, `pickedAt`). So the chat a
 * pickup went to is kept on this computer when Harbor starts it, as forks and
 * switches are (`forks.ts`, `switches.ts`); a pickup typed in a terminal is
 * found by its prompt, its agent and its time.
 */
import { useSyncExternalStore } from "react";

import type { HandoffRow } from "@/lib/api/handoffs";
import { isOutsideReposOrigin } from "@/lib/utils/outside-repos";

import {
  type AgentThread,
  type ChatLine,
  lineAt,
  type ThreadMessage,
} from "./model";

export const HANDOFF_LINKS_KEY = "harbor.threads.handoffLinks";

/** A pickup typed by hand this close to the server's pickedAt is that pickup. */
export const PICK_WINDOW_MS = 2 * 60 * 1000;

// ---- what became of a handoff ---------------------------------------------------

export type HandoffState = "open" | "picked" | "withdrawn" | "expired";

/** As the Handoffs page reads it: picked up wins, then withdrawn, then the offer's end. */
export function handoffState(row: HandoffRow, now: Date): HandoffState {
  if (row.pickedAt) return "picked";
  if (row.cancelledAt) return "withdrawn";
  if (Date.parse(row.offerUntil) <= now.getTime()) return "expired";
  return "open";
}

/** `github.com/acme/shop` as `shop`. */
export function projectName(repo: string): string {
  const segments = repo
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split(/[/:]/)
    .filter(Boolean);
  return segments[segments.length - 1] ?? repo;
}

/**
 * One project's origin however it was written (`https://github.com/a/b.git`,
 * `git@github.com:a/b`, `github.com/a/b`), for telling two apart.
 */
export function sameProject(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const key = (origin: string): string =>
    origin
      .trim()
      .toLowerCase()
      .replace(/^[a-z+]+:\/\//, "")
      .replace(/^[^@/]+@/, "")
      .replace(/^([^/:]+):(?!\d)/, "$1/")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  return key(a) === key(b);
}

// ---- the words the hooks read -----------------------------------------------------

/** What the app sends to load one handoff by its id. */
export function pickWords(id: string): string {
  return `handoff pick ${id}`;
}

/** What the app sends to ask the agent for its handoff note: the hooks' own command. */
export const HANDOFF_WORDS = "handoff";

const PICK_BY_ID = /^\/?handoff pick ((?=[a-z0-9]*\d)[a-z0-9]{20,40})[.!]?$/i;
const PICK_ANY =
  /^\/?(?:harbor:)?(?:harbor )?hand-?off (?:pick|pick up|load|resume)(?: \d)?[.!]?$|^(?:continue|resume|pick up|carry on)(?: where (?:i|we) (?:left off|stopped))? (?:from|in) (?:claude(?: code)?|codex|cursor|copilot)[.!]?$/i;

/** The id in "handoff pick <id>", or null. */
export function pickIdOf(text: string): string | null {
  const id = PICK_BY_ID.exec(text.trim().replace(/\s+/g, " "))?.[1];
  return id ? id.toLowerCase() : null;
}

/** A prompt that asks the hooks to load a handoff, by id or not. */
export function isPickPrompt(text: string): boolean {
  const words = text.trim().replace(/\s+/g, " ");
  return pickIdOf(words) !== null || PICK_ANY.test(words);
}

/** A pick by id as the chat shows it: the id is for the hooks, not for reading. */
export function shownPickWords(text: string): string | null {
  return pickIdOf(text) ? "handoff pick" : null;
}

// ---- which chat picked one up, kept on this computer ----------------------------

/** A pickup Harbor started: the handoff, and the chat it went to. */
export interface HandoffLink {
  readonly handoffId: string;
  readonly toId: string;
  readonly toVendor: string;
  readonly at: string;
}

function isLink(value: unknown): value is HandoffLink {
  if (typeof value !== "object" || value === null) return false;
  const { handoffId, toId, toVendor, at } = value as Record<string, unknown>;
  return (
    typeof handoffId === "string" &&
    handoffId !== "" &&
    typeof toId === "string" &&
    toId !== "" &&
    typeof toVendor === "string" &&
    typeof at === "string"
  );
}

/** The links kept on this computer; anything malformed is left out. */
export function readHandoffLinks(): HandoffLink[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(HANDOFF_LINKS_KEY) ?? "[]",
    );
    return Array.isArray(parsed) ? parsed.filter(isLink) : [];
  } catch {
    return [];
  }
}

const watchers = new Set<() => void>();
let cache: { raw: string | null; links: HandoffLink[] } | null = null;

function snapshot(): HandoffLink[] {
  const raw =
    typeof window === "undefined"
      ? null
      : window.localStorage.getItem(HANDOFF_LINKS_KEY);
  if (cache?.raw !== raw) cache = { raw, links: readHandoffLinks() };
  return cache.links;
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === HANDOFF_LINKS_KEY) watcher();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    watchers.delete(watcher);
    window.removeEventListener("storage", onStorage);
  };
}

const NO_LINKS: HandoffLink[] = [];

/** Every pickup Harbor started, kept current as one is added. */
export function useHandoffLinks(): readonly HandoffLink[] {
  return useSyncExternalStore(watch, snapshot, () => NO_LINKS);
}

/** Keep that `handoffId` was picked up in chat `toId`, on `toVendor`. */
export function rememberHandoffLink(link: HandoffLink): void {
  if (typeof window === "undefined") return;
  const rest = readHandoffLinks().filter(
    (each) => each.handoffId !== link.handoffId,
  );
  try {
    window.localStorage.setItem(
      HANDOFF_LINKS_KEY,
      JSON.stringify([...rest, link].slice(-200)),
    );
  } catch {
    // A full or blocked store only loses the link: the handoff still shows.
  }
  for (const watcher of watchers) watcher();
}

/** Forget every link: for tests. */
export function resetHandoffLinks(): void {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(HANDOFF_LINKS_KEY);
  }
  cache = null;
  for (const watcher of watchers) watcher();
}

// ---- a chat's handoffs ------------------------------------------------------------

/** One handoff as one chat sees it: one it left, or one it picked up. */
export interface HandoffMark {
  readonly role: "left" | "picked";
  readonly handoff: HandoffRow;
  readonly state: HandoffState;
  /** Where it goes in the chat: when it was saved, or when it was picked up. */
  readonly at: string;
  /** The other chat (who picked it up, or who left it), when Harbor knows it. */
  readonly otherId: string | null;
  /** The other chat's agent, when known. */
  readonly otherVendor: string | null;
}

function near(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const gap = Math.abs(Date.parse(a) - Date.parse(b));
  return Number.isFinite(gap) && gap <= PICK_WINDOW_MS;
}

/** A prompt that picked up `row`: by its id, or a plain pick at its time on its agent. */
function pickedBy(
  row: HandoffRow,
  vendor: string,
  prompt: { text: string; at: string | null },
): boolean {
  const id = pickIdOf(prompt.text);
  if (id) return id === row.id.toLowerCase();
  return (
    isPickPrompt(prompt.text) &&
    row.pickedVendor === vendor &&
    near(prompt.at, row.pickedAt)
  );
}

/** The chat that picked `row` up: the kept link, else a listed chat whose prompt did. */
function pickerOf(
  row: HandoffRow,
  links: readonly HandoffLink[],
  threads: readonly AgentThread[],
  self: ReadonlySet<string>,
): { id: string | null; vendor: string | null } {
  const link = links.find((each) => each.handoffId === row.id);
  if (link) return { id: link.toId, vendor: link.toVendor };
  if (!row.pickedAt) return { id: null, vendor: null };
  const found = threads.find(
    (thread) =>
      !self.has(thread.id) &&
      (thread.originUrl === null || sameProject(thread.originUrl, row.repo)) &&
      thread.prompts.some((prompt) => pickedBy(row, thread.vendor, prompt)),
  );
  return { id: found?.id ?? null, vendor: found?.vendor ?? row.pickedVendor };
}

/**
 * The handoffs one chat left or picked up, oldest first. `sessionIds` are the
 * chat's sessions (more than one after a switch between agents); `messages`
 * are its words as read, for a pickup typed by hand.
 */
export function handoffMarks(input: {
  sessionIds: readonly string[];
  vendor: string;
  messages: readonly ThreadMessage[];
  rows: readonly HandoffRow[];
  links: readonly HandoffLink[];
  threads: readonly AgentThread[];
  now: Date;
}): HandoffMark[] {
  const self = new Set(input.sessionIds);
  const listed = new Set(input.threads.map((thread) => thread.id));
  const shownId = (id: string | null): string | null =>
    id && listed.has(id) && !self.has(id) ? id : null;
  const marks: HandoffMark[] = [];
  const seen = new Set<string>();
  for (const row of input.rows) {
    if (seen.has(row.id)) continue;
    if (row.sessionId && self.has(row.sessionId)) {
      seen.add(row.id);
      const picker = pickerOf(row, input.links, input.threads, self);
      marks.push({
        role: "left",
        handoff: row,
        state: handoffState(row, input.now),
        at: row.createdAt,
        otherId: shownId(picker.id),
        otherVendor: picker.vendor ?? row.pickedVendor,
      });
      continue;
    }
    const link = input.links.find((each) => each.handoffId === row.id);
    const linked = link !== undefined && self.has(link.toId);
    const prompt = linked
      ? null
      : input.messages.find(
          (message) =>
            message.role === "user" &&
            pickedBy(row, message.vendor ?? input.vendor, message),
        );
    if (!linked && !prompt) continue;
    // A pick by id that did not load (withdrawn first) is not a pickup.
    if (!row.pickedAt) continue;
    seen.add(row.id);
    marks.push({
      role: "picked",
      handoff: row,
      state: "picked",
      at: row.pickedAt,
      otherId: shownId(row.sessionId ?? null),
      otherVendor: row.vendor,
    });
  }
  return marks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** A chat line, or one of its handoffs where it happened. */
export type HandoffLine = {
  readonly kind: "handoff";
  readonly mark: HandoffMark;
};

/**
 * The chat with its handoffs placed by time: each before the first line that
 * came after it, so a note saved after the agent's reply sits under it. One
 * with no later line goes at the foot.
 */
export function withHandoffLines(
  lines: readonly ChatLine[],
  marks: readonly HandoffMark[],
): (ChatLine | HandoffLine)[] {
  if (marks.length === 0) return [...lines];
  const pending = [...marks];
  const placed: (ChatLine | HandoffLine)[] = [];
  for (const line of lines) {
    const at = lineAt(line);
    const time = at ? Date.parse(at) : Number.NaN;
    while (
      pending.length > 0 &&
      !Number.isNaN(time) &&
      Date.parse((pending[0] as HandoffMark).at) < time
    ) {
      placed.push({ kind: "handoff", mark: pending.shift() as HandoffMark });
    }
    placed.push(line);
  }
  for (const mark of pending) placed.push({ kind: "handoff", mark });
  return placed;
}

// ---- the New chat page ------------------------------------------------------------

/** The project a folder's chats ran in, by their origin; null when none says. */
export function originOfFolder(
  folder: string | null,
  threads: readonly AgentThread[],
): string | null {
  if (!folder) return null;
  const origin =
    threads.find((thread) => thread.cwd === folder && thread.originUrl)
      ?.originUrl ?? null;
  return origin && !isOutsideReposOrigin(origin) ? origin : null;
}

/**
 * Handoffs waiting to be picked up in a project, newest first: open ones of
 * your own (not handed to someone else), and ones handed to you.
 */
export function waitingIn(
  origin: string | null,
  mine: readonly HandoffRow[],
  toMe: readonly HandoffRow[],
  now: Date,
): HandoffRow[] {
  if (!origin) return [];
  const rows = [...mine.filter((row) => row.to === null), ...toMe];
  const seen = new Set<string>();
  return rows
    .filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return sameProject(row.repo, origin) && handoffState(row, now) === "open";
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** The handoff a chat just saved: written by it, since `since`, newest first. */
export function savedSince(
  rows: readonly HandoffRow[],
  sessionId: string,
  since: string,
): HandoffRow | null {
  // The hook's clock and the app's are one computer's, but a second of slack costs nothing.
  const from = Date.parse(since) - 5_000;
  return (
    rows
      .filter(
        (row) =>
          row.sessionId === sessionId &&
          Date.parse(row.createdAt) >= from &&
          !row.pickedAt &&
          !row.cancelledAt,
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ??
    null
  );
}
