/**
 * One file's unified diff, drawn for reading: the old and new line numbers in
 * a quiet gutter, a sign column, and the code in the data face, wrapped so a
 * long line never pushes the panel sideways. Added and removed lines take a
 * light wash of the success and danger tokens, with the sign in full colour,
 * so the diff reads without colour too. Big files draw in pages. A live rule
 * the change breaks is said in one line under the first hunk.
 *
 * Given a chat (`comments`), a line on the new side shows a "+" on hover: a
 * click opens a box under it for a comment, a drag picks a range of lines in
 * one hunk. Saved comments sit under their last line (`diff-comments.ts`),
 * and so does the open box: it follows its code when lines move above it, and
 * goes to the top of the diff, saying so, when its code is gone.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { Plus, ShieldAlert } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { type BrokenRule, type DiffLine, parsePatch } from "./changes-model";
import { CommentBox, CommentCard } from "./diff-comment-parts";
import {
  addComment,
  deleteComment,
  type DiffComment,
  editComment,
  lineWords,
  newSideOf,
  placeComment,
  useDiffComments,
} from "./diff-comments";
import { OpenInEditorBar } from "./open-in-editor";

const MODE_WORDS: Record<BrokenRule["mode"], string> = {
  observe: "counted only",
  hold: "asks first",
  block: "blocked",
};

/** One rule the change breaks, in its own words on one line; the whole of it on hover. */
export function RuleLine({ rule }: { rule: BrokenRule }): React.ReactElement {
  return (
    <div
      data-rule={rule.ruleId}
      title={`${rule.text} (${MODE_WORDS[rule.mode]})`}
      className="flex min-w-0 items-center gap-1.5 border-b border-border px-3 py-1 font-sans text-xs text-text-secondary"
    >
      <ShieldAlert
        aria-hidden
        strokeWidth={1.75}
        className="size-3 flex-none text-status-warning"
      />
      <span className="flex-none text-text-tertiary">Rule:</span>
      <span className="min-w-0 truncate">{rule.text}</span>
    </div>
  );
}

/** Lines drawn at first, and added by each "Show more". */
export const DIFF_PAGE = 600;

const ROW_LOOK: Record<Exclude<DiffLine["kind"], "hunk">, string> = {
  add: "bg-status-success/[0.07] text-text-primary",
  del: "bg-status-danger/[0.07] text-text-primary",
  context: "text-text-secondary",
  note: "text-text-tertiary italic",
};

const SIGN: Record<Exclude<DiffLine["kind"], "hunk">, string> = {
  add: "+",
  del: "−",
  context: "",
  note: "",
};

const SIGN_LOOK: Record<Exclude<DiffLine["kind"], "hunk">, string> = {
  add: "text-status-success",
  del: "text-status-danger",
  context: "",
  note: "",
};

function numbers(line: DiffLine): [number | null, number | null] {
  if (line.kind === "add") return [null, line.newNo];
  if (line.kind === "del") return [line.oldNo, null];
  if (line.kind === "context") return [line.oldNo, line.newNo];
  return [null, null];
}

/** A row's part in commenting: its "+" and whether it is in the lines picked. */
interface RowComment {
  selected: boolean;
  onPlusDown: (event: React.MouseEvent) => void;
  onPlusClick: (event: React.MouseEvent) => void;
  onEnter: () => void;
}

function DiffRow({
  line,
  comment,
}: {
  line: DiffLine;
  /** Present on a new-side line of a diff that takes comments. */
  comment?: RowComment;
}): React.ReactElement {
  if (line.kind === "hunk") {
    return (
      <div
        data-kind="hunk"
        className="flex min-w-0 items-baseline gap-2 border-y border-border bg-text-primary/[0.025] px-4 py-1 text-text-tertiary first:border-t-0"
      >
        <span className="flex-none">{line.text.replace(/ @@.*$/, " @@")}</span>
        {line.section && (
          <span className="min-w-0 truncate text-text-secondary">
            {line.section}
          </span>
        )}
      </div>
    );
  }
  const [oldNo, newNo] = numbers(line);
  return (
    <div
      data-kind={line.kind}
      data-picked={comment?.selected ? "" : undefined}
      onMouseEnter={comment?.onEnter}
      className={cn(
        "grid grid-cols-[var(--gutter)_var(--gutter)_1.25rem_minmax(0,1fr)]",
        ROW_LOOK[line.kind],
        comment && "group/line relative",
        comment?.selected && "bg-text-primary/[0.08]",
      )}
    >
      {comment && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Comment on line ${newNo ?? ""}`}
          title="Comment on this line. Drag to pick more lines."
          onMouseDown={comment.onPlusDown}
          onClick={comment.onPlusClick}
          className="absolute left-0.5 top-px flex size-4 items-center justify-center rounded-sm bg-text-primary/10 text-text-secondary opacity-0 transition-opacity duration-press hover:bg-text-primary/20 hover:text-text-primary group-hover/line:opacity-100"
        >
          <Plus aria-hidden strokeWidth={2} className="size-3" />
        </button>
      )}
      <span className="select-none pr-2 text-right text-text-tertiary/80">
        {oldNo ?? ""}
      </span>
      <span className="select-none pr-2 text-right text-text-tertiary/80">
        {newNo ?? ""}
      </span>
      <span
        aria-hidden
        className={cn("select-none text-center", SIGN_LOOK[line.kind])}
      >
        {SIGN[line.kind]}
      </span>
      <span className="whitespace-pre-wrap pr-3 [overflow-wrap:anywhere]">
        {line.text === "" ? "​" : line.text}
      </span>
    </div>
  );
}

function RuleLines({
  rules,
}: {
  rules: readonly BrokenRule[] | undefined;
}): React.ReactElement | null {
  if (!rules || rules.length === 0) return null;
  return (
    <>
      {rules.map((rule) => (
        <RuleLine key={rule.ruleId} rule={rule} />
      ))}
    </>
  );
}

/** A row, and under the first hunk header the rules the change breaks. */
function DiffRowWithRules({
  line,
  rules,
  comment,
}: {
  line: DiffLine;
  rules: readonly BrokenRule[] | undefined;
  comment?: RowComment;
}): React.ReactElement {
  return (
    <>
      <DiffRow line={line} comment={comment} />
      <RuleLines rules={rules} />
    </>
  );
}

/** Which chat's comments a diff shows and takes, and for which file. */
export interface DiffCommentTarget {
  chatId: string;
  /** From the repo's top folder, as `ChangedFile.path`. */
  path: string;
  /**
   * Comments whose lines changed or left this diff are listed at its top, as
   * "changed" (the Changes tab, which is the file as it is now). Off, as in a
   * turn's diff, only comments whose code is shown here appear.
   */
  strays?: boolean;
}

/** Lines picked by row index, first to last as dragged. */
interface LinePick {
  anchor: number;
  head: number;
}

function newNoOf(line: DiffLine | undefined): number | null {
  return line?.kind === "add" || line?.kind === "context" ? line.newNo : null;
}

/**
 * The open box, tied to the same thing a saved comment is: the new-side lines
 * it was opened on and their code. The diff is read again every few seconds
 * while an agent runs, so the box is placed again each time like a comment.
 */
interface BoxAnchor {
  start: number;
  end: number;
  code: readonly string[];
}

/** Where the open box is drawn: under a row, or at the top when its lines changed. */
type BoxSpot =
  | { at: number; start: number; end: number; changed: false }
  | { at: null; start: number; end: number; changed: boolean };

/**
 * Commenting on one diff: the lines being picked with the "+" (a click picks
 * one, a drag picks a range within one hunk), the box open under them, the
 * comment being edited, and where each saved comment goes.
 */
function useLineComments(
  lines: readonly DiffLine[],
  target: DiffCommentTarget | undefined,
  shownRows: number,
): {
  rowComment: (at: number) => RowComment | undefined;
  under: ReadonlyMap<number, readonly DiffComment[]>;
  strays: readonly DiffComment[];
  box: BoxSpot | null;
  boxCode: readonly string[];
  saveBox: (text: string) => void;
  closeBox: () => void;
  editing: string | null;
  setEditing: (id: string | null) => void;
} {
  const chatId = target?.chatId ?? null;
  const path = target?.path ?? null;
  const showStrays = target?.strays ?? false;
  const saved = useDiffComments(chatId);
  const [pick, setPick] = useState<LinePick | null>(null);
  const pickRef = useRef<LinePick | null>(null);
  const [anchor, setAnchor] = useState<BoxAnchor | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);

  const hunkOf = useMemo(() => {
    const out: number[] = [];
    let hunk = -1;
    for (const line of lines) {
      if (line.kind === "hunk") hunk += 1;
      out.push(hunk);
    }
    return out;
  }, [lines]);

  const newSide = useMemo(() => newSideOf(lines), [lines]);

  /** The row each new-side line number is drawn on. */
  const rowOfNewNo = useMemo(() => {
    const out = new Map<number, number>();
    lines.forEach((line, at) => {
      const newNo = newNoOf(line);
      if (newNo !== null) out.set(newNo, at);
    });
    return out;
  }, [lines]);

  const { under, strays } = useMemo(() => {
    const byLine = new Map<number, DiffComment[]>();
    const lost: DiffComment[] = [];
    if (path === null) return { under: byLine, strays: lost };
    for (const comment of saved) {
      if (comment.path !== path) continue;
      const placed = placeComment(comment, newSide);
      if (placed.kind === "here") {
        const shown = { ...comment, start: placed.start, end: placed.end };
        byLine.set(placed.end, [...(byLine.get(placed.end) ?? []), shown]);
      } else if (showStrays) {
        lost.push(comment);
      }
    }
    return { under: byLine, strays: lost };
  }, [saved, path, newSide, showStrays]);

  const box = useMemo((): BoxSpot | null => {
    if (!anchor) return null;
    const placed = placeComment(anchor, newSide);
    if (placed.kind !== "here") {
      return { at: null, start: anchor.start, end: anchor.end, changed: true };
    }
    const at = rowOfNewNo.get(placed.end);
    // Its lines are past the rows drawn so far: kept open at the top, not lost.
    if (at === undefined || at >= shownRows) {
      return { at: null, start: placed.start, end: placed.end, changed: false };
    }
    return { at, start: placed.start, end: placed.end, changed: false };
  }, [anchor, newSide, rowOfNewNo, shownRows]);

  const rangeOf = (from: number, to: number): BoxAnchor | null => {
    const code: string[] = [];
    let start: number | null = null;
    let end: number | null = null;
    for (let at = from; at <= to; at += 1) {
      const line = lines[at];
      const newNo = newNoOf(line);
      if (newNo === null || !line) continue;
      start ??= newNo;
      end = newNo;
      code.push(line.text);
    }
    return start === null || end === null ? null : { start, end, code };
  };

  const openBox = (from: number, to: number): void => {
    setEditing(null);
    setAnchor(rangeOf(from, to));
  };

  const boxRows =
    box && !box.changed && box.at !== null
      ? { from: rowOfNewNo.get(box.start) ?? box.at, to: box.at }
      : null;
  const picked = pick
    ? {
        from: Math.min(pick.anchor, pick.head),
        to: Math.max(pick.anchor, pick.head),
      }
    : boxRows;

  const rowComment = (at: number): RowComment | undefined => {
    if (chatId === null || newNoOf(lines[at]) === null) return undefined;
    return {
      selected: picked !== null && at >= picked.from && at <= picked.to,
      onPlusDown: (event) => {
        if (event.button !== 0) return;
        // No text selection while dragging across the lines.
        event.preventDefault();
        const next = { anchor: at, head: at };
        pickRef.current = next;
        setPick(next);
        const up = (): void => {
          stopDrag.current = null;
          const done = pickRef.current;
          pickRef.current = null;
          setPick(null);
          if (!done) return;
          openBox(
            Math.min(done.anchor, done.head),
            Math.max(done.anchor, done.head),
          );
        };
        window.addEventListener("mouseup", up, { once: true });
        stopDrag.current = () => window.removeEventListener("mouseup", up);
      },
      onPlusClick: (event) => {
        // A mouse press opened the box already; a keyboard click (detail 0) opens it here.
        if (event.detail !== 0) return;
        openBox(at, at);
      },
      onEnter: () => {
        const now = pickRef.current;
        if (!now || now.head === at || hunkOf[at] !== hunkOf[now.anchor]) {
          return;
        }
        const next = { ...now, head: at };
        pickRef.current = next;
        setPick(next);
      },
    };
  };

  return {
    rowComment,
    under,
    strays,
    box,
    boxCode: anchor?.code ?? [],
    saveBox: (text) => {
      if (chatId !== null && path !== null && anchor && box) {
        // On its lines as they are now, or as written when they changed.
        addComment(chatId, {
          path,
          start: box.start,
          end: box.end,
          code: anchor.code,
          text,
        });
      }
      setAnchor(null);
    },
    closeBox: () => setAnchor(null),
    editing,
    setEditing,
  };
}

/** A saved comment, or its box while it is being edited. */
function SavedComment({
  chatId,
  comment,
  changed,
  editing,
  onEditing,
}: {
  chatId: string;
  comment: DiffComment;
  changed: boolean;
  editing: boolean;
  onEditing: (id: string | null) => void;
}): React.ReactElement {
  if (editing) {
    return (
      <CommentBox
        label={lineWords(comment.start, comment.end)}
        initial={comment.text}
        onSave={(text) => {
          editComment(chatId, comment.id, text);
          onEditing(null);
        }}
        onCancel={() => onEditing(null)}
      />
    );
  }
  return (
    <CommentCard
      comment={comment}
      changed={changed}
      onEdit={() => onEditing(comment.id)}
      onDelete={() => deleteComment(chatId, comment.id)}
    />
  );
}

export interface DiffViewProps {
  patch: string;
  /** The patch stops early, so the last line says the rest is left out. */
  cut: boolean;
  /** Live rules the change breaks, said under the first hunk; absent when none. */
  rules?: readonly BrokenRule[];
  /** The file's whole path, for "Open in editor" over the diff; absent, no button. */
  openPath?: string;
  /** The chat whose comments it shows and takes on its lines; absent, no comments. */
  comments?: DiffCommentTarget;
}

/** The same diff to draw: `comments` is compared by its fields, as callers build it anew each render. */
function sameDiffProps(before: DiffViewProps, after: DiffViewProps): boolean {
  return (
    before.patch === after.patch &&
    before.cut === after.cut &&
    before.rules === after.rules &&
    before.openPath === after.openPath &&
    before.comments?.chatId === after.comments?.chatId &&
    before.comments?.path === after.comments?.path &&
    before.comments?.strays === after.comments?.strays
  );
}

/** A file's diff. `patch` is git's unified diff for that one file. */
export const DiffView = memo(function DiffView({
  patch,
  cut,
  rules,
  openPath,
  comments,
}: DiffViewProps): React.ReactElement {
  const lines = useMemo(() => parsePatch(patch), [patch]);
  const [shown, setShown] = useState(DIFF_PAGE);
  const talk = useLineComments(lines, comments, shown);
  const widest = useMemo(() => {
    let most = 0;
    for (const line of lines) {
      const [oldNo, newNo] = numbers(line);
      most = Math.max(most, oldNo ?? 0, newNo ?? 0);
    }
    return String(most).length;
  }, [lines]);
  const visible = lines.length > shown ? lines.slice(0, shown) : lines;
  const hidden = lines.length - visible.length;
  // One flat, keyed list, so the open box (and a comment being edited) is
  // moved, not drawn anew, when its line moves: the words typed stay.
  const items: React.ReactElement[] = [];
  const boxItem = talk.box && (
    <CommentBox
      key="box"
      label={lineWords(talk.box.start, talk.box.end)}
      changed={talk.box.changed}
      code={talk.boxCode}
      onSave={talk.saveBox}
      onCancel={talk.closeBox}
    />
  );
  const savedItem = (
    chatId: string,
    comment: DiffComment,
    changed: boolean,
  ): React.ReactElement => (
    <SavedComment
      key={`comment-${comment.id}`}
      chatId={chatId}
      comment={comment}
      changed={changed}
      editing={talk.editing === comment.id}
      onEditing={talk.setEditing}
    />
  );
  if (boxItem && talk.box?.at === null) items.push(boxItem);
  if (comments) {
    for (const comment of talk.strays) {
      items.push(savedItem(comments.chatId, comment, true));
    }
  }
  visible.forEach((line, at) => {
    items.push(
      <DiffRowWithRules
        key={`row-${at}`}
        line={line}
        rules={at === 0 && line.kind === "hunk" ? rules : undefined}
        comment={talk.rowComment(at)}
      />,
    );
    const newNo = newNoOf(line);
    if (comments && newNo !== null) {
      for (const comment of talk.under.get(newNo) ?? []) {
        items.push(savedItem(comments.chatId, comment, false));
      }
    }
    if (boxItem && talk.box?.at === at) items.push(boxItem);
  });
  return (
    <div
      role="region"
      aria-label="Diff"
      style={
        {
          "--gutter": `calc(${Math.max(2, widest)}ch + 0.75rem)`,
        } as React.CSSProperties
      }
      className="font-mono text-2xs leading-[18px] [font-variant-ligatures:none] [tab-size:4]"
    >
      {openPath && <OpenInEditorBar path={openPath} />}
      {(rules?.length ?? 0) > 0 && visible[0]?.kind !== "hunk" && (
        <RuleLines rules={rules} />
      )}
      {items}
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShown((now) => now + DIFF_PAGE)}
          className={cn(
            "flex h-8 w-full items-center justify-center border-t border-border font-sans text-xs text-text-secondary transition-colors duration-press hover:bg-text-primary/[0.04] hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          Show {Math.min(hidden, DIFF_PAGE).toLocaleString("en-US")} more of{" "}
          {hidden.toLocaleString("en-US")} lines
        </button>
      )}
      {cut && hidden === 0 && (
        <p className="border-t border-border px-3 py-2 font-sans text-xs text-text-tertiary">
          The rest of this file is left out: the changes are over the 200 KB
          Harbor shows.
        </p>
      )}
    </div>
  );
}, sameDiffProps);
