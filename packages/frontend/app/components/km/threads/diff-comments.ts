/**
 * Comments the person leaves on diff lines, for the agent to act on: kept per
 * chat on this computer (localStorage), so switching chats or a reload finds
 * them where they were. A comment is tied to a file, a line or range on the
 * new side, and the code on those lines when it was written, so a file that
 * changed since never makes it point at the wrong line: it moves with its
 * code, or it says "Line changed".
 *
 * Pure apart from the store at the foot, so the rules are tested without a page.
 */
import { useSyncExternalStore } from "react";

import type { ChangedFile, DiffLine } from "./changes-model";

/** One comment on a line or a range of lines of a file's new side. */
export interface DiffComment {
  readonly id: string;
  /** From the repo's top folder, as `ChangedFile.path`. */
  readonly path: string;
  /** The first line it is on, numbered as the file is now (the new side). */
  readonly start: number;
  /** The last line; the same as `start` for one line. */
  readonly end: number;
  /** The code on `start..end` when the comment was written. */
  readonly code: readonly string[];
  readonly text: string;
  /** ISO time it was written or last edited. */
  readonly at: string;
  /** Put in the chat's box already: kept, drawn quieter, cleared on request. */
  readonly sent: boolean;
}

/** What a new comment needs: the rest is filled in. */
export type NewDiffComment = Pick<
  DiffComment,
  "path" | "start" | "end" | "code" | "text"
>;

/** The longest comment kept, in characters. */
export const MAX_COMMENT = 5_000;
/** The most comments kept for one chat; the oldest go first past it. */
export const MAX_COMMENTS = 200;

/** "src/app.ts:12", or "src/app.ts:12-14" for a range. */
export function commentPlace(
  comment: Pick<DiffComment, "path" | "start" | "end">,
): string {
  const lines =
    comment.start === comment.end
      ? `${comment.start}`
      : `${comment.start}-${comment.end}`;
  return `${comment.path}:${lines}`;
}

/** "Line 12", or "Lines 12 to 14" for a range. */
export function lineWords(start: number, end: number): string {
  return start === end ? `Line ${start}` : `Lines ${start} to ${end}`;
}

/** The new side of a parsed diff: each line number shown, with its code. */
export function newSideOf(lines: readonly DiffLine[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of lines) {
    if (line.kind === "add" || line.kind === "context") {
      out.set(line.newNo, line.text);
    }
  }
  return out;
}

/** Where a comment goes in one diff. */
export type CommentPlacement =
  /** Its code is on `start..end` here (where it was, or where it moved to). */
  | { kind: "here"; start: number; end: number }
  /** Its lines are in this diff with other code on them. */
  | { kind: "changed" }
  /** Neither its lines nor its code are in this diff. */
  | { kind: "absent" };

function codeAt(
  newSide: ReadonlyMap<number, string>,
  start: number,
  code: readonly string[],
): boolean {
  return code.every((text, offset) => newSide.get(start + offset) === text);
}

/**
 * Where a comment goes in a diff: on its own lines when their code is still
 * the same, else on the nearest place the same code is shown, else "changed"
 * when its lines are shown with other code, else "absent".
 */
export function placeComment(
  comment: Pick<DiffComment, "start" | "end" | "code">,
  newSide: ReadonlyMap<number, string>,
): CommentPlacement {
  const span = comment.code.length;
  if (span > 0 && codeAt(newSide, comment.start, comment.code)) {
    return {
      kind: "here",
      start: comment.start,
      end: comment.start + span - 1,
    };
  }
  let best: number | null = null;
  if (span > 0) {
    for (const lineNo of newSide.keys()) {
      if (!codeAt(newSide, lineNo, comment.code)) continue;
      if (
        best === null ||
        Math.abs(lineNo - comment.start) < Math.abs(best - comment.start)
      ) {
        best = lineNo;
      }
    }
  }
  if (best !== null) return { kind: "here", start: best, end: best + span - 1 };
  for (let lineNo = comment.start; lineNo <= comment.end; lineNo += 1) {
    if (newSide.has(lineNo)) return { kind: "changed" };
  }
  return { kind: "absent" };
}

/**
 * The comments whose code is no longer where they were written, by the
 * working tree's diff: a file that left the diff, or lines that changed.
 * A comment whose code moved but is still in the diff counts as in place.
 */
export function changedComments(
  comments: readonly DiffComment[],
  files: readonly ChangedFile[],
  parse: (patch: string) => DiffLine[],
): Set<string> {
  const sides = new Map<string, Map<number, string> | null>();
  const sideOf = (path: string): Map<number, string> | null => {
    if (sides.has(path)) return sides.get(path) ?? null;
    const file = files.find((one) => one.path === path);
    const side = file?.patch ? newSideOf(parse(file.patch)) : null;
    sides.set(path, side);
    return side;
  };
  const out = new Set<string>();
  for (const comment of comments) {
    const side = sideOf(comment.path);
    if (!side || placeComment(comment, side).kind !== "here") {
      out.add(comment.id);
    }
  }
  return out;
}

/** A fence longer than any run of backticks in the code, so the code cannot close it. */
function fenceFor(code: readonly string[]): string {
  let longest = 0;
  for (const line of code) {
    for (const ticks of line.match(/`+/g) ?? []) {
      longest = Math.max(longest, ticks.length);
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/** The first line of the message the comments are sent in. */
export const COMMENTS_INTRO =
  "I left comments on your changes. Please work through each one:";

/**
 * The comments as one message for the agent: a short intro line, then for
 * each comment, by file and line, `path:line` (or `path:start-end`), the code
 * it is on in a fenced block, and the comment. A comment in `changed` says its
 * lines have changed since, so the agent reads the code as it was.
 */
export function formatComments(
  comments: readonly DiffComment[],
  changed: ReadonlySet<string> = new Set(),
): string {
  const ordered = [...comments].sort(
    (one, two) =>
      one.path.localeCompare(two.path) ||
      one.start - two.start ||
      one.end - two.end,
  );
  const blocks = ordered.map((comment) => {
    const fence = fenceFor(comment.code);
    const place = changed.has(comment.id)
      ? `${commentPlace(comment)} (this code has changed since the comment)`
      : commentPlace(comment);
    return `${place}\n${fence}\n${comment.code.join("\n")}\n${fence}\n${comment.text.trim()}`;
  });
  return `${COMMENTS_INTRO}\n\n${blocks.join("\n\n")}\n`;
}

/* The store: comments per chat, in localStorage and held in memory. */

const PREFIX = "harbor.threads.comments.";
const NONE: readonly DiffComment[] = [];
const held = new Map<string, readonly DiffComment[]>();
const listeners = new Set<() => void>();

function isComment(value: unknown): value is DiffComment {
  if (typeof value !== "object" || value === null) return false;
  const one = value as Record<string, unknown>;
  return (
    typeof one.id === "string" &&
    typeof one.path === "string" &&
    Number.isInteger(one.start) &&
    Number.isInteger(one.end) &&
    Array.isArray(one.code) &&
    one.code.every((line) => typeof line === "string") &&
    typeof one.text === "string" &&
    typeof one.at === "string" &&
    typeof one.sent === "boolean"
  );
}

function fromStorage(chatId: string): readonly DiffComment[] {
  if (typeof window === "undefined") return NONE;
  try {
    const raw = window.localStorage.getItem(PREFIX + chatId);
    if (!raw) return NONE;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return NONE;
    const kept = parsed.filter(isComment);
    return kept.length > 0 ? kept : NONE;
  } catch {
    // Unreadable or blocked storage: start with none rather than fail the page.
    return NONE;
  }
}

/** The comments kept for a chat, oldest first; the same array until they change. */
export function readComments(chatId: string | null): readonly DiffComment[] {
  if (!chatId) return NONE;
  const now = held.get(chatId);
  if (now) return now;
  const read = fromStorage(chatId);
  held.set(chatId, read);
  return read;
}

function save(chatId: string, comments: readonly DiffComment[]): void {
  const kept =
    comments.length > MAX_COMMENTS
      ? comments.slice(comments.length - MAX_COMMENTS)
      : comments;
  held.set(chatId, kept.length > 0 ? kept : NONE);
  if (typeof window !== "undefined") {
    try {
      if (kept.length === 0) window.localStorage.removeItem(PREFIX + chatId);
      else window.localStorage.setItem(PREFIX + chatId, JSON.stringify(kept));
    } catch {
      // Storage full or blocked: the comments stay for this run of the app.
    }
  }
  for (const listener of listeners) listener();
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Keep a new comment on a chat; returns it as kept. */
export function addComment(chatId: string, input: NewDiffComment): DiffComment {
  const comment: DiffComment = {
    id: newId(),
    path: input.path,
    start: input.start,
    end: input.end,
    code: [...input.code],
    text: input.text.trim().slice(0, MAX_COMMENT),
    at: new Date().toISOString(),
    sent: false,
  };
  save(chatId, [...readComments(chatId), comment]);
  return comment;
}

/** New words for a comment; an edited comment is unsent again, since the agent has not seen them. */
export function editComment(chatId: string, id: string, text: string): void {
  save(
    chatId,
    readComments(chatId).map((comment) =>
      comment.id === id
        ? {
            ...comment,
            text: text.trim().slice(0, MAX_COMMENT),
            at: new Date().toISOString(),
            sent: false,
          }
        : comment,
    ),
  );
}

/** Forget one comment. */
export function deleteComment(chatId: string, id: string): void {
  save(
    chatId,
    readComments(chatId).filter((comment) => comment.id !== id),
  );
}

/** Mark comments as put in the chat's box. */
export function markSent(chatId: string, ids: readonly string[]): void {
  const sent = new Set(ids);
  save(
    chatId,
    readComments(chatId).map((comment) =>
      sent.has(comment.id) ? { ...comment, sent: true } : comment,
    ),
  );
}

/** Forget every comment already sent. */
export function clearSent(chatId: string): void {
  save(
    chatId,
    readComments(chatId).filter((comment) => !comment.sent),
  );
}

/** Called whenever any chat's comments change; returns the way to stop. */
export function subscribeComments(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Drop what is held in memory, so the next read comes from storage, as after a reload. */
export function dropHeldComments(): void {
  held.clear();
}

/** A chat's comments, drawn again whenever they change anywhere on the page. */
export function useDiffComments(chatId: string | null): readonly DiffComment[] {
  return useSyncExternalStore(
    subscribeComments,
    () => readComments(chatId),
    () => NONE,
  );
}
