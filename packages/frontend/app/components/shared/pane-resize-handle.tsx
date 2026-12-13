/**
 * The drag handle on a detail pane's left edge. Drag it to make the pane
 * wider or narrower, double-click it to go back to the default, or focus it
 * and use the arrow keys. It goes in the grid that holds the list and the
 * pane (which must be `relative`), and stands on the pane's left border.
 */
import { useRef } from "react";

import { PANE_KEY_STEP, type PaneWidth } from "@/hooks/use-pane-width";
import { cn } from "@/lib/utils";

/** The grip's width, in pixels: wider than the line, to be easy to catch. */
const GRIP = 7;

export function PaneResizeHandle({
  pane,
  label = "Resize the side panel",
  className,
}: {
  pane: PaneWidth;
  label?: string;
  className?: string;
}): React.ReactElement {
  const drag = useRef<{ x: number; width: number } | null>(null);

  const end = (): void => {
    drag.current = null;
    document.body.style.removeProperty("user-select");
    document.body.style.removeProperty("cursor");
  };

  // A focusable separator is the ARIA window splitter, an interactive widget;
  // jsx-a11y counts every separator as static, so it is told so here.
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={pane.width}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = { x: event.clientX, width: pane.width };
        // No text gets selected, and the cursor holds, while dragging.
        document.body.style.userSelect = "none";
        document.body.style.cursor = "col-resize";
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        // The pane is on the right: dragging left makes it wider.
        pane.resize(drag.current.width + drag.current.x - event.clientX);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={pane.reset}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          pane.resize(pane.width + PANE_KEY_STEP);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          pane.resize(pane.width - PANE_KEY_STEP);
        }
      }}
      // Centred on the pane's left border, wherever the pane is now.
      style={{ right: pane.width - GRIP / 2 }}
      className={cn(
        // A 7px grip on the border; only its 1px line shows, on hover or focus.
        "group/resize absolute inset-y-0 z-20 w-[7px] cursor-col-resize touch-none outline-none",
        className,
      )}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-[3px] w-px bg-transparent transition-colors duration-fast group-hover/resize:bg-ring/50 group-focus-visible/resize:bg-ring group-active/resize:bg-ring/70"
      />
    </div>
  );
}
