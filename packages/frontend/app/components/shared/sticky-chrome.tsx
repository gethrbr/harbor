/**
 * The page's controls, as a floating layer rather than a band.
 *
 * It assumes `ContextPage`'s gutters: the `-mx-4 lg:-mx-8` below is a negative
 * margin sized to that shell's padding, so the band reaches the window edges.
 * A page outside `ContextPage` needs the margin re-stated via `className`.
 *
 * The controls pin above edge-to-edge content. The height is measured
 * (`onHeightChange`), not a constant, so a sticky table head can pin below it
 * even when the toolbar wraps.
 */
import { useEffect, useRef } from "react";

import { cn } from "@/lib/utils";

export function StickyChrome({
  onHeightChange,
  children,
  className,
}: {
  /**
   * Fired with the pinned layer's height in px, on mount and on every resize.
   *
   * Optional: it exists so a second sticky layer (a table `<thead>`) can pin
   * below this one. Without a consumer no `ResizeObserver` is created.
   */
  onHeightChange?: (height: number) => void;
  children: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || !onHeightChange) return;

    // `ResizeObserver`, not a one-shot `getBoundingClientRect()`: the toolbar
    // reflows when filters wrap, when the count line appears, and when the
    // measurement caveat gains a clause - a height read once at mount is right
    // until the first of those, and then silently wrong.
    const observer = new ResizeObserver(([entry]) => {
      onHeightChange(entry.target.getBoundingClientRect().height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [onHeightChange]);

  return (
    <div
      ref={ref}
      className={cn(
        // `z-30`, above the `<thead>`'s `z-10` and the row hover states,
        // and below the shell toolbar's `z-40`. `top-[--app-header-h]`, not
        // `top-0`: the shell toolbar is sticky in the same scroll box, so
        // `top-0` would pin both layers to one line.
        "sticky top-[--app-header-h] z-30",
        // Full-bleed out of `ContextPage`'s padded column, so the band reaches
        // the window edges - inset, it would leave two vertical seams at the
        // sides where rows scroll past untouched.
        "-mx-4 lg:-mx-8",
        /**
         * Opaque. A fade-to-transparent band would leave the last ~12px of
         * this box clear, below the glass, so rows would be sliced through
         * their text just above the column labels, which pin flush against
         * the bottom of this box. There is no runway to fade into.
         */
        "bg-background",
        className,
      )}
    >
      {/* No glass panel: the controls sit on the band as one open toolbar
          row, aligned to the card's left edge. Material stays on chrome that
          floats over content; this band is part of the page. */}
      <div className="px-4 pb-3 pt-3 lg:px-8">
        {/* The panel owns the space between its children, not the children:
            two stacked callers (a banner above a toolbar) would otherwise sit
            flush. `gap-2.5` matches the panel's `py-2.5`, and `gap` needs two
            children, so a single child is unchanged. */}
        <div className="flex flex-col gap-2.5">{children}</div>
      </div>
    </div>
  );
}
