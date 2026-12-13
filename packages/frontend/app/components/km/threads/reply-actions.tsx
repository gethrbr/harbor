/**
 * The one action row under every agent reply, in a fixed order: Copy, Save as
 * how-to, Second opinion (its agent and model in a chevron on the same
 * button), then the time.
 *
 * When it shows: on hover of the reply or while a key is in the row, and
 * always under the newest reply.
 *
 * What it holds: an action that does not apply to this reply is left out,
 * never greyed. The rules, all of them:
 * - Copy: always.
 * - Save as how-to: when the reply has steps, a numbered list of two or more
 *   items (`hasSteps`), and the page can save one.
 * - Second opinion: under the newest reply only, once its answer has ended,
 *   when another agent is installed and the chat's folder is known
 *   (`second-opinion.tsx` decides and passes `opinion`, or null).
 */
import { useEffect, useState } from "react";

import {
  Check,
  ChevronDown,
  Copy,
  ListOrdered,
  MessagesSquare,
} from "lucide-react";

import { timeLabel } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

import { AgentModelPicker } from "./model-picker";
import type { OpinionChoice } from "./second-opinion-model";

/** One action: a 28px ghost button, icon then label. */
const ACTION = cn(
  "flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-text-tertiary transition-colors duration-fast hover:bg-accent hover:text-text-primary data-[state=open]:bg-accent data-[state=open]:text-text-primary [&_svg]:size-3.5 [&_svg]:flex-none",
  KM_FOCUS,
);

/** A numbered list item, "1." or "1)", at the start of a line. */
const NUMBERED = /^\s{0,3}\d+[.)]\s+\S/;

/**
 * The reply has steps: two or more numbered list items, outside code blocks.
 * A bulleted list alone is not steps (agents use bullets for findings).
 */
export function hasSteps(text: string): boolean {
  let inCode = false;
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inCode = !inCode;
    else if (!inCode && NUMBERED.test(line)) count++;
    if (count >= 2) return true;
  }
  return false;
}

/** The second opinion's ask, as `second-opinion.tsx` offers it for a reply. */
export interface OpinionAction {
  /** The agent and model it asks. */
  choice: OpinionChoice;
  onPick: (choice: OpinionChoice) => void;
  onAsk: () => void;
  /** The agent's name, for the button's label and tooltip. */
  agent: string;
}

function CopyAction({ text }: { text: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      onClick={() => {
        void copyText(text).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
      className={ACTION}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/** "Second opinion" and its chevron: one button, two halves. */
function OpinionActionButton({
  opinion,
}: {
  opinion: OpinionAction;
}): React.ReactElement {
  return (
    <span className="flex items-center">
      <button
        type="button"
        onClick={opinion.onAsk}
        title={`${opinion.agent} answers your last question too, only reading the folder, and you see both answers side by side`}
        aria-label={`Second opinion from ${opinion.agent}`}
        className={cn(ACTION, "rounded-e-none pe-1")}
      >
        <MessagesSquare aria-hidden />
        Second opinion
      </button>
      <AgentModelPicker
        vendor={opinion.choice.vendor}
        model={opinion.choice.model}
        onPick={(vendor, model) => opinion.onPick({ vendor, model })}
        trigger={{
          className: cn(ACTION, "rounded-s-none px-1"),
          children: <ChevronDown aria-hidden />,
        }}
      />
    </span>
  );
}

/** The action row under one agent reply (see the file's comment for the rules). */
export function ReplyActions({
  text,
  at,
  latest,
  onSaveHowTo,
  opinion = null,
}: {
  text: string;
  at: string | null;
  /** The newest reply: the row always shows. */
  latest: boolean;
  /** Open "Save as how-to" with the reply; absent where the page cannot save one. */
  onSaveHowTo?: (text: string) => void;
  opinion?: OpinionAction | null;
}): React.ReactElement {
  const steps = onSaveHowTo && hasSteps(text);
  return (
    <div
      data-reply-actions=""
      className={cn(
        "-ms-2 flex h-7 items-center gap-0.5 transition-opacity duration-base",
        !latest &&
          "opacity-0 focus-within:opacity-100 group-hover/message:opacity-100 has-[[data-state=open]]:opacity-100",
      )}
    >
      <CopyAction text={text} />
      {steps && (
        <button
          type="button"
          title="Write these steps down as a how-to every agent can open"
          onClick={() => onSaveHowTo(text)}
          className={ACTION}
        >
          <ListOrdered aria-hidden />
          Save as how-to
        </button>
      )}
      {opinion && <OpinionActionButton opinion={opinion} />}
      {at && (
        <time
          dateTime={at}
          className="ms-1.5 text-xs tabular-nums text-text-tertiary"
        >
          {timeLabel(at)}
        </time>
      )}
    </div>
  );
}
