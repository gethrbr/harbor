/**
 * What the Threads page draws while it reads: a chat's messages, and on the
 * first visit the whole page (the thread list and the chat beside it).
 *
 * Each shape sits where the real thing will, at its real size: the person's
 * bubble on the right, the agent's reply at reading width on the chat's line
 * height, list rows at their two-line 44px. The group waits 150ms before it
 * shows (`.skeleton-group` in app.css), so a quick read never flashes grey.
 * The bars pulse slowly; under reduced motion they hold still.
 */
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import { CHAT_TEXT } from "./chat-parts";

/** A bar's fill and its pulse, which stops when the person asks for less motion. */
const BAR = "rounded-sm bg-muted motion-reduce:animate-none";

/** One line of a message: the chat's own line box (14.5px at 1.6), a bar in it. */
function TextLine({ width }: { width: string }): React.ReactElement {
  return (
    <div className="flex h-[1.6em] items-center">
      <Skeleton className={cn("h-2.5", BAR, width)} />
    </div>
  );
}

/** The person's message: the bubble's own box, border and padding, on the right. */
function UserBubble({ width }: { width: string }): React.ReactElement {
  return (
    <div className="flex justify-end">
      <div
        className={cn("rounded-2xl border border-border px-3.5 py-2.5", width)}
      >
        <TextLine width="w-full" />
      </div>
    </div>
  );
}

/** The agent's reply: lines at reading width, the last one short. */
function AgentBlock({
  widths,
}: {
  widths: readonly string[];
}): React.ReactElement {
  return (
    <div>
      {widths.map((width, at) => (
        <TextLine key={at} width={width} />
      ))}
    </div>
  );
}

/**
 * A chat's messages while it is read: two turns, each your message and the
 * agent's reply, spaced as the chat spaces them (16px between rows).
 * `waited` skips the 150ms wait, for when the page already held the last
 * chat that long.
 */
export function ChatSkeleton({
  waited = false,
}: {
  waited?: boolean;
}): React.ReactElement {
  return (
    <div
      role="status"
      data-chat-skeleton
      className={cn("skeleton-group flex flex-col gap-4", CHAT_TEXT)}
      // Inline: app.css sets `.skeleton-group` after the utilities, so a
      // utility class could not take the wait away.
      style={waited ? { animationDelay: "0s" } : undefined}
    >
      <span className="sr-only">Reading this chat…</span>
      <div aria-hidden className="flex flex-col gap-4">
        <UserBubble width="w-[42%]" />
        <AgentBlock widths={["w-full", "w-[94%]", "w-[97%]", "w-[58%]"]} />
        <UserBubble width="w-[30%]" />
        <AgentBlock widths={["w-[98%]", "w-[90%]", "w-[72%]"]} />
      </div>
    </div>
  );
}

/**
 * The line a chat shows when it could not be read: what went wrong, and a
 * way to try again. What Harbor kept of the chat still shows under it.
 */
export function ChatReadError({
  reason,
  onRetry,
  retrying,
}: {
  reason: string;
  onRetry: () => void;
  retrying: boolean;
}): React.ReactElement {
  return (
    <div
      role="alert"
      className="mb-5 flex items-center justify-center gap-2 text-xs text-text-secondary"
    >
      <p className="min-w-0 truncate" title={reason}>
        Harbor could not read this chat: {withoutStop(reason)}.
      </p>
      <Button
        variant="outline"
        size="xs"
        onClick={onRetry}
        disabled={retrying}
        className="flex-none"
      >
        {retrying ? "Retrying" : "Retry"}
      </Button>
    </div>
  );
}

/** "It failed." reads as "It failed" inside a sentence that ends on its own stop. */
function withoutStop(text: string): string {
  return text.trim().replace(/[.!]+$/, "");
}

/** The list's title widths, row by row: chat names are never one length. */
const TITLE_WIDTHS = ["w-[78%]", "w-[56%]", "w-[68%]", "w-[46%]", "w-[84%]"];
const PLACE_WIDTHS = ["w-[40%]", "w-[52%]", "w-[34%]", "w-[46%]", "w-[30%]"];

/**
 * The Threads page on its first read: the list column (its search field, a
 * day heading, rows at their real 44px) and beside it the chat (its 44px
 * header with a title and a branch, the messages, the reply box).
 */
export function ThreadsSkeleton({
  listWidth,
  rows = 9,
}: {
  listWidth: number;
  rows?: number;
}): React.ReactElement {
  return (
    <div
      role="status"
      data-threads-skeleton
      className="skeleton-group relative flex min-h-0 flex-1 overflow-hidden border-t border-border"
    >
      <span className="sr-only">Reading your threads…</span>
      <div
        aria-hidden
        style={{ width: listWidth }}
        className="flex min-h-0 flex-none flex-col border-r border-border"
      >
        <div className="flex flex-none flex-col gap-1 px-3 pb-1 pt-2">
          <div className="h-7 rounded-md border border-[hsl(var(--edge))] bg-card" />
        </div>
        <div className="flex h-8 flex-none items-end px-4 pb-1.5">
          <Skeleton className={cn("h-2 w-12", BAR)} />
        </div>
        {Array.from({ length: rows }, (_, row) => (
          <div key={row} className="px-1.5">
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 px-2.5 py-[5px]">
              <Skeleton className={cn("size-4 rounded-full", BAR)} />
              <div className="grid gap-y-0.5">
                <div className="flex h-4 items-center">
                  <Skeleton
                    className={cn(
                      "h-2",
                      BAR,
                      TITLE_WIDTHS[row % TITLE_WIDTHS.length],
                    )}
                  />
                </div>
                <div className="flex h-4 items-center">
                  <Skeleton
                    className={cn(
                      "h-1.5 bg-muted/70",
                      BAR,
                      PLACE_WIDTHS[row % PLACE_WIDTHS.length],
                    )}
                  />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
      <div aria-hidden className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 flex-none items-center gap-2 border-b border-border px-5">
          <Skeleton className={cn("size-4 rounded-full", BAR)} />
          <Skeleton className={cn("h-2.5 w-48", BAR)} />
          <Skeleton className={cn("h-5 w-24 rounded-md bg-muted/70", BAR)} />
        </div>
        {/* The chat's column: `CHAT_COLUMN` in thread-view.tsx, which imports this file. */}
        <div className="mx-auto w-full max-w-[calc(46rem+3rem)] flex-1 px-6 pt-6">
          <ChatSkeleton waited />
        </div>
      </div>
    </div>
  );
}
