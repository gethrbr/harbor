/**
 * The pieces of commenting on a diff: the small box a comment is written in
 * (under the line it is on), a saved comment with Edit and Delete, and the
 * Changes tab's bar that puts every unsent comment in the chat's box as one
 * message. The comments themselves live in `diff-comments.ts`.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { MessageSquarePlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import { type ChangedFile, parsePatch } from "./changes-model";
import {
  changedComments,
  clearSent,
  type DiffComment,
  formatComments,
  lineWords,
  markSent,
  MAX_COMMENT,
  useDiffComments,
} from "./diff-comments";
import { PANEL_ACTION, PANEL_X } from "./panel-frame";

/** Where comment pieces sit in a diff: the code's left edge, in the sans face. */
const IN_DIFF = "border-y border-border bg-background px-3 py-2 font-sans";

export interface CommentBoxProps {
  /** "Line 12" or "Lines 12 to 14": what the comment is on. */
  label: string;
  /** The words already there, when editing. */
  initial?: string;
  /** Its code is no longer on its lines: the box says so and shows the code as it was. */
  changed?: boolean;
  /** The code the box is on, shown when `changed`. */
  code?: readonly string[];
  onSave: (text: string) => void;
  onCancel: () => void;
}

/**
 * The box a comment is written in. Cmd+Enter (Ctrl+Enter) saves, Escape
 * closes it; an empty comment cannot be saved.
 */
export function CommentBox({
  label,
  initial = "",
  changed = false,
  code = [],
  onSave,
  onCancel,
}: CommentBoxProps): React.ReactElement {
  const [text, setText] = useState(initial);
  const field = useRef<HTMLTextAreaElement>(null);
  // The box opens where the person just clicked, so the words go straight in.
  useEffect(() => {
    field.current?.focus();
  }, []);
  const empty = text.trim() === "";
  const save = (): void => {
    if (!empty) onSave(text);
  };
  return (
    <div data-comment-box="" className={cn(IN_DIFF, "flex flex-col gap-2")}>
      <span className="text-xs text-text-tertiary">
        {label}
        {changed && (code.length > 1 ? " · Lines changed" : " · Line changed")}
      </span>
      {changed && code.length > 0 && (
        <pre className="whitespace-pre-wrap font-mono text-2xs text-text-tertiary [overflow-wrap:anywhere]">
          {code.join("\n")}
        </pre>
      )}
      <Textarea
        ref={field}
        aria-label={`Comment on ${label.toLowerCase()}`}
        placeholder="Say what to change here"
        value={text}
        maxLength={MAX_COMMENT}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
            return;
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          }
        }}
        className="min-h-[56px] resize-y px-2.5 py-1.5 text-xs md:text-xs"
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onCancel}
          className="text-text-secondary"
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={empty}
          onClick={save}
          title="Save (Cmd+Enter)"
        >
          {initial ? "Save" : "Comment"}
        </Button>
      </div>
    </div>
  );
}

export interface CommentCardProps {
  comment: DiffComment;
  /** Its code is no longer on its lines: the card says so and shows the code as it was. */
  changed?: boolean;
  onEdit: () => void;
  onDelete: () => void;
}

/** A saved comment under its line, with Edit and Delete; quieter once sent. */
export function CommentCard({
  comment,
  changed = false,
  onEdit,
  onDelete,
}: CommentCardProps): React.ReactElement {
  return (
    <div
      data-comment={comment.id}
      data-sent={comment.sent ? "" : undefined}
      className={cn(
        IN_DIFF,
        "flex flex-col gap-1",
        comment.sent && "text-text-tertiary opacity-60",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-text-tertiary">
        <span className="min-w-0 truncate">
          {changed
            ? `${lineWords(comment.start, comment.end)} changed`
            : lineWords(comment.start, comment.end)}
        </span>
        {comment.sent && <span>· Sent</span>}
        <span className="ml-auto flex flex-none items-center gap-0.5">
          <button
            type="button"
            onClick={onEdit}
            className={cn(PANEL_ACTION, "h-5 px-1 text-text-tertiary")}
          >
            Edit
          </button>
          <button
            type="button"
            onClick={onDelete}
            className={cn(
              PANEL_ACTION,
              "h-5 px-1 text-text-tertiary hover:text-status-danger",
            )}
          >
            Delete
          </button>
        </span>
      </div>
      {changed && (
        <pre className="whitespace-pre-wrap font-mono text-2xs text-text-tertiary [overflow-wrap:anywhere]">
          {comment.code.join("\n")}
        </pre>
      )}
      <p className="whitespace-pre-wrap text-xs text-text-primary [overflow-wrap:anywhere]">
        {comment.text}
      </p>
    </div>
  );
}

export interface CommentsBarProps {
  chatId: string;
  /** The agent the chat writes to, by name: "Send to Claude Code". */
  agent: string;
  /** The working tree's changed files, to tell which comments' lines changed since. */
  files: readonly ChangedFile[];
  /** Puts words in the chat's box (never sends); false when the box is locked. Absent, no Send. */
  onSend?: (text: string) => boolean;
}

/**
 * The Changes tab's bar while a chat has comments: how many, "Send to <agent>"
 * that puts every unsent one in the chat's box as one message (marking them
 * sent), and "Clear sent". Nothing shows when there are none.
 */
export function CommentsBar({
  chatId,
  agent,
  files,
  onSend,
}: CommentsBarProps): React.ReactElement | null {
  const comments = useDiffComments(chatId);
  const [locked, setLocked] = useState(false);
  const unsent = useMemo(
    () => comments.filter((comment) => !comment.sent),
    [comments],
  );
  const sentCount = comments.length - unsent.length;
  if (comments.length === 0) return null;
  const send = (): void => {
    if (!onSend || unsent.length === 0) return;
    const changed = changedComments(unsent, files, parsePatch);
    const took = onSend(formatComments(unsent, changed));
    setLocked(!took);
    if (took) {
      markSent(
        chatId,
        unsent.map((comment) => comment.id),
      );
    }
  };
  const words =
    unsent.length > 0
      ? unsent.length === 1
        ? "1 comment"
        : `${unsent.length.toLocaleString("en-US")} comments`
      : `${sentCount.toLocaleString("en-US")} sent`;
  return (
    <div
      role="group"
      aria-label="Comments on the diff"
      className={cn(
        "flex h-10 flex-none items-center gap-2 border-b border-border text-xs",
        PANEL_X,
      )}
    >
      <span className="min-w-0 truncate font-medium text-text-secondary">
        {words}
      </span>
      {unsent.length > 0 && sentCount > 0 && (
        <span className="flex-none text-text-tertiary">
          {sentCount.toLocaleString("en-US")} sent
        </span>
      )}
      {locked && (
        <span className="min-w-0 truncate text-text-tertiary">
          The box is locked, so nothing was added.
        </span>
      )}
      <span className="ml-auto flex flex-none items-center gap-1">
        {sentCount > 0 && (
          <button
            type="button"
            onClick={() => clearSent(chatId)}
            className={cn(PANEL_ACTION, "text-text-tertiary")}
          >
            Clear sent
          </button>
        )}
        {onSend && unsent.length > 0 && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={send}
            title="Puts the comments in the chat's box. Nothing is sent until you send it."
          >
            <MessageSquarePlus aria-hidden />
            Send to {agent}
          </Button>
        )}
      </span>
    </div>
  );
}
