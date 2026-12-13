/**
 * The choices on a learning that waits in To fix, where it shows in a chat:
 * Keep, Edit or Drop for a suggestion; for one that disagrees with a rule
 * Harbor has, which of the two wins. One look for the chat's line and the
 * Memory panel's row (`chat-to-fix.ts` holds the writes).
 */
import { useCallback, useState } from "react";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { ConflictResolveAction } from "@/lib/api/conflicts";
import { cn } from "@/lib/utils";

import {
  type ChatFixItem,
  choiceDrops,
  conflictState,
  decidedWords,
  type FixChoice,
  useChatFixItem,
  useChatToFixContext,
} from "./chat-to-fix";
import type { ThreadLearning } from "./model";

/** A rule is at least this long, as the review queue's editor asks. */
const MIN_RULE = 5;

/** Where a learning's To fix item stands on its line. */
export interface FixLine {
  /** What waits, or what waited until a choice here went through; null when nothing does. */
  readonly item: ChatFixItem | null;
  /** The state once decided here, in plain words; null while it waits. */
  readonly decided: string | null;
  /** The choice took it out of use: the line reads struck through. */
  readonly dropped: boolean;
  readonly pending: boolean;
  readonly choose: (choice: FixChoice) => Promise<void>;
}

/**
 * A line's item and its choice. The item is held once a choice is made:
 * the queue drops it at once (before the answer), and the line still has to
 * say what happened to it.
 */
export function useFixLine(learning: ThreadLearning): FixLine {
  const context = useChatToFixContext();
  const waiting = useChatFixItem(learning);
  const [held, setHeld] = useState<ChatFixItem | null>(null);
  const [decided, setDecided] = useState<string | null>(null);
  const [dropped, setDropped] = useState(false);
  const [pending, setPending] = useState(false);
  const item = held ?? waiting;
  const choose = async (choice: FixChoice): Promise<void> => {
    if (!context || !item || pending) return;
    setHeld(item);
    setPending(true);
    try {
      if (await context.decide(item, choice)) {
        setDecided(decidedWords(item, choice));
        setDropped(choiceDrops(item, choice));
        return;
      }
      setHeld(null);
    } finally {
      setPending(false);
    }
  };
  return { item, decided, dropped, pending, choose };
}

/** The state a waiting item puts on its line. */
export function fixState(item: ChatFixItem): string {
  return item.kind === "conflict"
    ? conflictState(item.conflict)
    : "Waiting for your review";
}

const QUIET = cn(
  "h-7 flex-none px-2 text-xs font-normal text-text-secondary hover:text-text-primary",
  KM_FOCUS,
);
const MAIN = cn("h-7 flex-none px-2.5 text-xs font-medium", KM_FOCUS);

/** The choices of a pair, in the order the queue's card puts them. */
const CONFLICT_CHOICES: readonly {
  action: ConflictResolveAction;
  label: string;
}[] = [
  { action: "KEEP_CHALLENGER", label: "Use the new one" },
  { action: "KEEP_INCUMBENT", label: "Keep the old one" },
  { action: "KEEP_BOTH", label: "Keep both" },
];

function choiceTitle(
  item: Extract<ChatFixItem, { kind: "conflict" }>,
  action: ConflictResolveAction,
): string | undefined {
  if (action === "KEEP_CHALLENGER") return "The old rule is archived.";
  if (action === "KEEP_INCUMBENT") {
    return item.conflict.challenger.kind === "LANDED"
      ? "The new one is archived."
      : "The new one is dropped.";
  }
  return undefined;
}

/**
 * The rule a learning disagrees with, then the choices; or Keep, Edit and
 * Drop, with Edit opening the sentence to reword in place.
 */
export function FixControls({
  line,
  className,
}: {
  line: FixLine;
  className?: string;
}): React.ReactElement | null {
  const [draft, setDraft] = useState<string | null>(null);
  // The box takes the keys as Edit opens it: Edit was the person's own click.
  const focusOnOpen = useCallback(
    (node: HTMLTextAreaElement | null) => node?.focus(),
    [],
  );
  const { item, decided, pending, choose } = line;
  if (!item || decided !== null) return null;

  if (item.kind === "conflict") {
    const old = item.conflict.incumbent.body;
    return (
      <div className={cn("flex flex-col gap-1.5", className)}>
        <p
          dir="auto"
          title={old}
          className="line-clamp-2 text-xs leading-5 text-text-secondary"
        >
          <span className="text-text-tertiary">Your rule: </span>
          {old}
        </p>
        <div
          role="group"
          aria-label="Which one wins"
          className="flex flex-wrap items-center gap-1"
        >
          {CONFLICT_CHOICES.map(({ action, label }, index) => (
            <Button
              key={action}
              type="button"
              size="sm"
              variant={index === 0 ? "secondary" : "ghost"}
              disabled={pending}
              title={choiceTitle(item, action)}
              onClick={() => void choose({ type: "resolve", action })}
              className={index === 0 ? MAIN : QUIET}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
    );
  }

  if (draft !== null) {
    const ok = draft.trim().length >= MIN_RULE;
    return (
      <form
        className={cn("flex flex-col gap-1.5", className)}
        onSubmit={(event) => {
          event.preventDefault();
          if (ok) void choose({ type: "edit", text: draft });
        }}
      >
        <Textarea
          aria-label="The rule, in your words"
          value={draft}
          ref={focusOnOpen}
          rows={2}
          disabled={pending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(null);
          }}
          className="min-h-[52px] resize-none px-2 py-1.5 text-xs leading-5 md:text-xs"
        />
        <div className="flex items-center gap-1">
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            disabled={!ok || pending}
            className={MAIN}
          >
            {pending ? "Keeping" : "Keep"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => setDraft(null)}
            className={QUIET}
          >
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div
      role="group"
      aria-label="Keep it?"
      className={cn("flex items-center gap-1", className)}
    >
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={pending}
        onClick={() => void choose({ type: "keep" })}
        className={MAIN}
      >
        Keep
      </Button>
      {item.editable && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => setDraft(item.learning.text)}
          className={QUIET}
        >
          Edit
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={pending}
        onClick={() => void choose({ type: "drop" })}
        className={QUIET}
      >
        Drop
      </Button>
    </div>
  );
}
