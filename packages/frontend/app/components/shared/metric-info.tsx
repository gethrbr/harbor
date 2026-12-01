/**
 * The "what does this number actually count?" affordance.
 *
 * A toggletip, not a tooltip: a tooltip opens on hover and focus, and a tap
 * sends neither. It is a button that opens on click, tap, Enter or Space and
 * stays until Escape, an outside click or a second press. A mouse resting on it still opens it, and leaving closes it
 * again unless it was clicked open. Focus stays on the button, so the text is
 * announced through a polite live region beside it rather than by moving the
 * reader into the bubble.
 */
import { useState } from "react";

import { Info } from "lucide-react";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

interface MetricInfoProps {
  tooltip: string;
  className?: string;
  label?: string;
}

export function MetricInfo({
  tooltip,
  className,
  label,
}: MetricInfoProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  // Clicked open: it stays when the mouse leaves. Hovered open: it doesn't.
  const [pinned, setPinned] = useState(false);

  const close = () => {
    setOpen(false);
    setPinned(false);
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => (next ? setOpen(true) : close())}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={label ?? "What this metric means"}
            // A plain button, not a disclosure: the press announces the words
            // (the live region below) instead of opening a panel to walk
            // into, so Radix's expanded / popup / controls would describe a
            // place a screen reader never goes. It also keeps a definition
            // from reading as something to expand in a table's header.
            aria-expanded={undefined}
            aria-haspopup={undefined}
            aria-controls={undefined}
            className={cn(
              "inline-flex shrink-0 cursor-help items-center text-text-tertiary hover:text-text-secondary",
              className,
            )}
            // Radix's own toggle would shut a definition the mouse had
            // already opened, so the first press after a hover would read as
            // "nothing happened". A press pins it; a press on a pinned one
            // closes it.
            onClick={(event) => {
              event.preventDefault();
              if (open && pinned) {
                close();
                return;
              }
              setOpen(true);
              setPinned(true);
            }}
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") setOpen(true);
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === "mouse" && !pinned) setOpen(false);
            }}
          >
            <Info className="size-3" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          // The tooltip's look and size, which this replaced.
          className="w-auto max-w-[280px] px-3 py-1.5 text-xs leading-snug"
          // The live region below is what a screen reader hears; the bubble
          // is the same words for the eye, so it is not read a second time.
          aria-hidden
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {tooltip}
        </PopoverContent>
      </Popover>
      <span role="status" className="sr-only">
        {open ? tooltip : ""}
      </span>
    </>
  );
}
