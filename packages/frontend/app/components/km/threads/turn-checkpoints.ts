/**
 * Checkpoints of the turns Harbor ran in a chat, as the desktop app keeps
 * them (`packages/desktop/src/thread-checkpoints.ts`): what each turn
 * changed, and the reverts that can still be undone. Pure, so it is tested
 * without a page. A turn run outside Harbor has no checkpoint and shows
 * nothing.
 */
import type { ChangedFile } from "./changes-model";

export interface CheckpointTurn {
  /** Harbor's own count of the turns it ran in this chat. */
  readonly turn: number;
  /** The words sent, at most 500 characters. */
  readonly prompt: string;
  readonly startedAt: string;
  /** Null while the turn runs. */
  readonly endedAt: string | null;
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  /**
   * The agent session it ran in, set by the page: a chat that moved between
   * agents has turns in each, each counted from 1.
   */
  readonly threadId?: string;
}

export interface CheckpointRevert {
  readonly id: string;
  readonly turn: number;
  readonly at: string;
  readonly files: number;
  /** The agent session its turn ran in, set by the page (see `CheckpointTurn`). */
  readonly threadId?: string;
}

/** A turn's key across the sessions of a chat. */
export function turnKey(turn: { threadId?: string; turn: number }): string {
  return `${turn.threadId ?? ""}:${turn.turn}`;
}

/**
 * The turns and reverts of every session of a chat as one, each tagged with
 * its session, the turns in the order they ran.
 */
export function mergeSessions(
  bySession: readonly {
    threadId: string;
    turns: readonly CheckpointTurn[];
    reverts: readonly CheckpointRevert[];
  }[],
): { turns: CheckpointTurn[]; reverts: CheckpointRevert[] } {
  const turns = bySession
    .flatMap((each) =>
      each.turns.map((turn) => ({ ...turn, threadId: each.threadId })),
    )
    .sort(
      (a, b) =>
        Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.turn - b.turn,
    );
  const reverts = bySession.flatMap((each) =>
    each.reverts.map((revert) => ({ ...revert, threadId: each.threadId })),
  );
  return { turns, reverts };
}

export type ThreadTurnsReply =
  | { ok: true; turns: CheckpointTurn[]; reverts: CheckpointRevert[] }
  | { ok: false; error: string };

export type TurnDiffReply =
  | { ok: true; files: ChangedFile[]; truncated: boolean }
  | { ok: false; error: string };

export interface RestoreFailure {
  readonly path: string;
  readonly reason: string;
}

export type TurnRevertReply =
  | { ok: true; revertId: string; files: number; failed: RestoreFailure[] }
  | { ok: false; error: string };

export type RevertUndoReply =
  | { ok: true; files: number; failed: RestoreFailure[] }
  | { ok: false; error: string };

interface ChatRef {
  threadId: string;
  cwd: string;
}

/** The part of `window.harbor` the turn lines use; absent in a browser and in an older app. */
export interface CheckpointsBridge {
  threadTurns?(request: ChatRef): Promise<ThreadTurnsReply>;
  threadTurnDiff?(request: ChatRef & { turn: number }): Promise<TurnDiffReply>;
  threadRevertPreview?(
    request: ChatRef & { turn: number },
  ): Promise<TurnDiffReply>;
  threadRevert?(request: ChatRef & { turn: number }): Promise<TurnRevertReply>;
  threadUndoRevert?(
    request: ChatRef & { revertId: string },
  ): Promise<RevertUndoReply>;
}

/** The bridge, read at call time so a test can install or remove it. */
export function checkpointsBridge(): CheckpointsBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as CheckpointsBridge | undefined) ?? null;
}

/** The little a placement needs to know about a drawn line. */
export interface PlacedLine {
  readonly kind: string;
  /** A message's role and words; absent for other lines. */
  readonly role?: "user" | "agent";
  readonly text?: string;
  readonly at: string | null;
}

/** What goes under a drawn line: a turn's changes, or a revert. */
export type TurnMark =
  | {
      readonly kind: "turn";
      readonly checkpoint: CheckpointTurn;
      /** The turn's number in the chat as the person reads it (its prompt's place). */
      readonly chatTurn: number;
    }
  | {
      readonly kind: "revert";
      readonly revert: CheckpointRevert;
      /** The chat's number for the turn reverted to before; null when it is not in view. */
      readonly chatTurn: number | null;
    };

/** How far from the turn's own times its prompt may be stamped. */
const SLACK_MS = 2 * 60_000;

/** Words as compared: no image marks, spaces folded. */
function plain(text: string): string {
  return text
    .replace(/\[Image #\d+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sameWords(message: string, prompt: string): boolean {
  const said = plain(message);
  const sent = plain(prompt);
  if (sent === "") return true;
  if (said === "") return false;
  const head = Math.min(200, sent.length, said.length);
  return said.slice(0, head) === sent.slice(0, head);
}

function inTime(at: string | null, turn: CheckpointTurn, now: number): boolean {
  if (!at) return true;
  const when = Date.parse(at);
  if (Number.isNaN(when)) return true;
  const start = Date.parse(turn.startedAt) - SLACK_MS;
  const end = (turn.endedAt ? Date.parse(turn.endedAt) : now) + SLACK_MS;
  return when >= start && when <= end;
}

/**
 * Where each turn's line and each revert line goes: the key is the index of
 * the drawn line they sit under. A finished turn sits under the last line of
 * its answer (before the date over the next prompt); a revert sits under the
 * last line from before it happened.
 */
export function placeMarks(
  lines: readonly PlacedLine[],
  turns: readonly CheckpointTurn[],
  reverts: readonly CheckpointRevert[],
  now: number = Date.now(),
): Map<number, TurnMark[]> {
  const marks = new Map<number, TurnMark[]>();
  const put = (index: number, mark: TurnMark): void => {
    const list = marks.get(index) ?? [];
    list.push(mark);
    marks.set(index, list);
  };
  const prompts: number[] = [];
  lines.forEach((line, index) => {
    if (line.kind === "message" && line.role === "user") prompts.push(index);
  });

  // Each turn claims the first prompt after the last one claimed that says its words in its time.
  const chatTurnOf = new Map<string, number>();
  let from = 0;
  // In the order they ran: by their count alone, two sessions' turns 1 collide.
  const ordered = [...turns].sort(
    (a, b) =>
      Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.turn - b.turn,
  );
  for (const turn of ordered) {
    for (let at = from; at < prompts.length; at += 1) {
      const line = lines[prompts[at]];
      if (
        sameWords(line.text ?? "", turn.prompt) &&
        inTime(line.at, turn, now)
      ) {
        chatTurnOf.set(turnKey(turn), at + 1);
        from = at + 1;
        if (turn.endedAt) {
          let end =
            at + 1 < prompts.length ? prompts[at + 1] - 1 : lines.length - 1;
          while (end > prompts[at] && lines[end].kind === "date") end -= 1;
          put(end, { kind: "turn", checkpoint: turn, chatTurn: at + 1 });
        }
        break;
      }
    }
  }

  for (const revert of [...reverts].sort((a, b) => a.at.localeCompare(b.at))) {
    if (lines.length === 0) break;
    const when = Date.parse(revert.at);
    let index = lines.length - 1;
    for (let at = 0; at < lines.length; at += 1) {
      const stamp = lines[at].at ? Date.parse(lines[at].at ?? "") : Number.NaN;
      if (lines[at].kind !== "date" && stamp > when) {
        index = Math.max(0, at - 1);
        break;
      }
    }
    while (index > 0 && lines[index].kind === "date") index -= 1;
    put(index, {
      kind: "revert",
      revert,
      chatTurn: chatTurnOf.get(turnKey(revert)) ?? null,
    });
  }
  return marks;
}

/** "1 file changed", "3 files changed". */
export function filesChanged(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"} changed`;
}
