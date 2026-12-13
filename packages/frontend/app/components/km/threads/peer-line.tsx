/**
 * A message another agent session sent into this chat (a teammate's report),
 * as one quiet line: "Message from pr-tab · Tell panel-design about PR tab
 * edits". A click opens its words under it. It is never drawn as the person's
 * bubble: the person only ever sees there what they typed.
 */
import { useId, useState } from "react";

import { ChevronRight, MessageSquareShare } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import type { ThreadPeerMessage } from "./model";
import { ReplyMarkdown } from "./reply-markdown";

/** The "[to panel-design] " address some summaries start with: the line says who. */
const ADDRESS = /^\[to [^\]]+\]\s*/;

export function ChatPeerMessage({
  peer,
}: {
  peer: ThreadPeerMessage;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const body = useId();
  const summary = peer.summary?.replace(ADDRESS, "") ?? null;
  const hasWords = peer.text.trim() !== "";
  return (
    <div className="flex flex-col py-0.5 text-xs leading-5 text-text-tertiary">
      <button
        type="button"
        aria-expanded={hasWords ? open : undefined}
        aria-controls={hasWords ? body : undefined}
        disabled={!hasWords}
        onClick={() => setOpen((shown) => !shown)}
        className={cn(
          "-mx-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 text-left transition-colors enabled:hover:bg-accent enabled:hover:text-text-secondary",
          KM_FOCUS,
        )}
      >
        <MessageSquareShare aria-hidden className="size-3 flex-none" />
        <span className="min-w-0 truncate">
          Message from{" "}
          <span className="font-medium text-text-secondary">{peer.from}</span>
          {summary && <> &middot; {summary}</>}
        </span>
        {hasWords && (
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3 flex-none transition-transform duration-fast",
              open && "rotate-90",
            )}
          />
        )}
      </button>
      {hasWords && open && (
        <div
          id={body}
          className="mt-1.5 rounded-lg border border-border px-3 py-2 text-xs leading-5 text-text-secondary [&_code]:font-mono [&_li]:mb-0.5 [&_p:last-child]:mb-0 [&_p]:mb-2 [&_ul]:list-disc [&_ul]:ps-5"
        >
          <ReplyMarkdown text={peer.text} />
        </div>
      )}
    </div>
  );
}
