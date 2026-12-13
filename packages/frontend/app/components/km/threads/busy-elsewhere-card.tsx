/**
 * The card for a message the chat never got, because the chat is running in
 * Claude Code in another window (`busy-elsewhere.ts`). Amber, not red: nothing
 * broke, it needs you. Your words stay on the card, never as a sent bubble, so
 * nothing is lost, with the two ways on: a copy of the chat that gets the
 * message now, or another try once the other window has finished.
 */
import { AppWindow } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { BUSY_ELSEWHERE } from "./busy-elsewhere";

const BUTTON = cn(
  "inline-flex h-7 flex-none items-center whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-[background-color,color,transform] duration-press active:scale-[0.97] motion-reduce:active:scale-100",
  KM_FOCUS,
);

export function BusyElsewhereCard({
  text,
  images = [],
  onCopy,
  onRetry,
}: {
  /** What you typed, kept here because it was not sent. */
  text: string;
  /** Thumbnails of the images that went with it. */
  images?: readonly string[];
  /** "Continue in a copy"; absent where a copy cannot be made. */
  onCopy?: () => void;
  /** "Try again", for once the other window has finished. */
  onRetry: () => void;
}): React.ReactElement {
  return (
    <section
      role="alert"
      aria-label="Message not sent"
      className="overflow-hidden rounded-xl bg-status-warning/5"
    >
      <header className="flex items-start gap-2.5 px-3.5 pb-2 pt-3">
        <AppWindow
          aria-hidden
          className="mt-0.5 size-4 flex-none text-status-warning"
        />
        <div className="min-w-0 flex-1">
          <p className="text-xs text-text-primary">{BUSY_ELSEWHERE}</p>
          <p className="mt-0.5 text-2xs text-text-tertiary">
            Your message was not sent. It is kept here.
          </p>
        </div>
      </header>
      <div className="mx-3.5 rounded-lg border-[0.5px] border-border bg-card px-3 py-2">
        {images.length > 0 && (
          <p className="text-2xs text-text-tertiary">
            {images.length === 1
              ? "With 1 image"
              : `With ${images.length} images`}
          </p>
        )}
        <p className="quiet-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs text-text-primary">
          {text}
        </p>
      </div>
      <footer className="flex items-center justify-end gap-1.5 px-3.5 py-2.5">
        <button
          type="button"
          title="Send it to this chat again once it has finished in the other window"
          onClick={onRetry}
          className={cn(
            BUTTON,
            "border-[0.5px] border-border text-text-primary hover:bg-accent",
          )}
        >
          Try again
        </button>
        {onCopy && (
          <button
            type="button"
            title="Start a new chat with everything said so far, and send your message there"
            onClick={onCopy}
            className={cn(
              BUTTON,
              "bg-primary text-primary-foreground hover:bg-primary/90",
            )}
          >
            Continue in a copy
          </button>
        )}
      </footer>
    </section>
  );
}
