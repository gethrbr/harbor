/**
 * Harbor's memory, said in the chat where it happened. "Harbor learned" sits
 * under the words a rule was read from, with where it stands and Undo, so a
 * wrong rule is one click from gone. "Harbor stopped" sits under the ask the
 * agent was working on when the guard refused (or held) a call, with the rule
 * that did it.
 */
import { useState } from "react";

import { motion, useReducedMotion } from "framer-motion";

import { HarbourMark } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { StoppedActions } from "./chat-guardrails";
import { CROSSFADE, MESSAGE, RISE } from "./chat-motion";
import { FixControls, fixState, useFixLine } from "./fix-controls";
import type {
  ThreadBlock,
  ThreadLearning,
  ThreadLearningStatus,
} from "./model";

/** Where a learning stands, in the words the line shows. */
export const LEARNED_STATE: Record<ThreadLearningStatus, string> = {
  staged: "Waiting for your review",
  live: "Every agent gets it now",
  dismissed: "Not kept",
};

/** A preference is the person's own and nobody reviews it: it is live once saved. */
export const PREFERENCE_LIVE = "Your preference, every agent gets it now";

/** The words for where this learning stands. */
function learnedState(
  learning: ThreadLearning,
  status: ThreadLearningStatus,
): string {
  if (learning.kind === "PREFERENCE" && status === "live") {
    return PREFERENCE_LIVE;
  }
  return LEARNED_STATE[status];
}

/** A learning's type as the card says it: GOTCHA is "Gotcha". */
export function kindWord(kind: string | null): string | null {
  const word = kind?.trim().toLowerCase() ?? "";
  return word === "" ? null : word.charAt(0).toUpperCase() + word.slice(1);
}

/** A Harbor line's card in the chat: shared by the lines of `howto-line.tsx`. */
export const CARD =
  "flex items-start gap-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5";

const SUBJECT =
  "break-all rounded-md bg-muted px-1 py-px font-mono text-xs text-text-primary";

export function Mark(): React.ReactElement {
  return (
    <span
      aria-hidden
      className="mt-px grid size-5 flex-none place-items-center rounded-md bg-neutral-200 ring-1 ring-inset ring-border"
    >
      <HarbourMark className="size-3 text-text-primary" />
    </span>
  );
}

export function Appear({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: RISE }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.6 }}
      transition={reduced ? CROSSFADE : MESSAGE}
      className="py-1.5"
    >
      {children}
    </motion.div>
  );
}

/**
 * "Harbor learned: ..." with its state and Undo. `onUndo` resolves true when
 * the learning was taken back; false leaves it as it was (the caller said why).
 * Without `onUndo` (no Harbor to ask) there is no Undo. When it waits in To
 * fix (`chat-to-fix.ts`), the line carries its choices instead: Keep, Edit or
 * Drop, or which rule wins when it disagrees with one Harbor has.
 */
export function ChatLearned({
  learning,
  onUndo,
  saving = false,
}: {
  learning: ThreadLearning;
  onUndo?: (learning: ThreadLearning) => Promise<boolean>;
  /** The agent asked Harbor to save it in the answer coming in, and Harbor has not answered yet. */
  saving?: boolean;
}): React.ReactElement {
  const [undone, setUndone] = useState(false);
  const [pending, setPending] = useState(false);
  const fix = useFixLine(learning);
  const status: ThreadLearningStatus =
    undone || fix.dropped ? "dismissed" : learning.status;
  const undo = async (): Promise<void> => {
    if (!onUndo || pending) return;
    setPending(true);
    try {
      if (await onUndo(learning)) setUndone(true);
    } finally {
      setPending(false);
    }
  };
  const state = undone
    ? "Undone"
    : saving
      ? "Saving"
      : (fix.decided ??
        (fix.item ? fixState(fix.item) : learnedState(learning, status)));
  const type = kindWord(learning.kind);
  return (
    <Appear>
      <div className={cn(CARD, status === "dismissed" && "opacity-60")}>
        <Mark />
        <div className="min-w-0 flex-1">
          <p className="text-xs leading-5 text-text-tertiary">
            <span className="font-medium text-text-primary">
              Harbor learned
            </span>
            {" · "}
            {state}
          </p>
          <p
            dir="auto"
            className={cn(
              "text-sm leading-5 text-text-primary",
              status === "dismissed" && "line-through decoration-text-tertiary",
            )}
          >
            {learning.text}
          </p>
          {(type || learning.shortId) && (
            <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-text-tertiary">
              {type}
              {type && learning.shortId && <span aria-hidden>·</span>}
              {learning.shortId && (
                <code className="font-mono">{learning.shortId}</code>
              )}
            </p>
          )}
          {!undone && <FixControls line={fix} className="mt-2" />}
        </div>
        {/* A waiting item's Drop does what Undo would, so it shows alone. */}
        {onUndo && !saving && status !== "dismissed" && !fix.item && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() => void undo()}
            className="-my-0.5 h-7 flex-none px-2 text-xs text-text-secondary"
          >
            {pending ? "Undoing" : "Undo"}
          </Button>
        )}
      </div>
    </Appear>
  );
}

/** "Harbor stopped `<command>`", or held it for the person's OK, with the rule that did it. */
export function ChatStopped({
  block,
}: {
  block: ThreadBlock;
}): React.ReactElement {
  const verb = block.outcome === "asked" ? "held" : "stopped";
  return (
    <Appear>
      <div className={CARD}>
        <Mark />
        <div className="min-w-0 flex-1">
          <p className="text-sm leading-5 text-text-primary">
            <span className="font-medium">Harbor {verb}</span>{" "}
            <code className={SUBJECT}>{block.subject}</code>
            {block.outcome === "asked" && (
              <span className="text-text-secondary"> for your OK</span>
            )}
          </p>
          <p dir="auto" className="mt-0.5 text-xs leading-5 text-text-tertiary">
            Rule: {block.rule}
          </p>
          <StoppedActions block={block} />
        </div>
      </div>
    </Appear>
  );
}
