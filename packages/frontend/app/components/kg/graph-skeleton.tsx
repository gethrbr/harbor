/**
 * `/graph`'s loading state: the page's own shape, drawn empty.
 *
 * `GraphSkeleton` paints one seeded constellation while the manifest is in
 * flight, and `KgGraphView` paints the same one over its own canvas until the
 * first frame lands, so the hand-off changes nothing on screen. It carries
 * `role="status"` so a screen reader is not left in silence.
 */
import { GHOST_CONSTELLATION } from "@/components/kg/ghost-constellation";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * The field of dots and edges.
 *
 * `position` is an inline style, not the `absolute` utility: `.skeleton`
 * declares `position: relative` and `app.css` is emitted after the utilities
 * layer, so a class would lose and every dot would stack at the top-left.
 *
 * Edges are one SVG, dots are elements. The lines stretch with the container
 * (`non-scaling-stroke` keeps a hairline); the dots must not stretch.
 */
export function GhostGraph({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden",
        className,
      )}
    >
      <svg
        className="absolute inset-0 h-full w-full"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
      >
        {GHOST_CONSTELLATION.edges.map((edge, i) => (
          <line
            key={i}
            x1={edge.x1 * 100}
            y1={edge.y1 * 100}
            x2={edge.x2 * 100}
            y2={edge.y2 * 100}
            className="stroke-neutral-150"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      {GHOST_CONSTELLATION.dots.map((dot, i) => (
        <span
          key={i}
          className="skeleton rounded-full bg-neutral-150"
          style={
            {
              position: "absolute",
              left: `${dot.x * 100}%`,
              top: `${dot.y * 100}%`,
              width: dot.size,
              height: dot.size,
              marginLeft: -dot.size / 2,
              marginTop: -dot.size / 2,
              "--skeleton-delay": `${dot.delay}s`,
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  );
}

/**
 * The whole route, empty: the field and the glass controls at its corners.
 * There is no inspector: the real view opens its card only when asked.
 *
 * The toolbar is not drawn here. It renders for real throughout the load, off
 * local state, and replacing a working lens picker with a grey pill would take
 * away a control the reader already has.
 */
export function GraphSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading the graph"
      className="skeleton-group absolute inset-0"
    >
      <GhostGraph />

      {/* Top-left: the search pill, shut, and the numbers beside it (`xl`
          only, as in the real view). */}
      <div className="absolute left-4 top-4 z-20 flex items-center gap-2">
        <div className="glass grid size-9 place-items-center rounded-2xl">
          <Skeleton className="size-3.5 rounded-md" />
        </div>
        <div className="glass hidden h-9 items-center rounded-lg px-3.5 xl:flex">
          <Skeleton className="h-2.5 w-52 rounded-full" />
        </div>
      </div>

      {/* Top-right: the Insights button, at every width as in the real view.
          No card: nothing is open at rest. */}
      <div className="glass absolute right-4 top-4 z-20 flex h-9 items-center gap-1.5 rounded-lg px-3.5">
        <Skeleton className="size-3.5 rounded-md" />
        <Skeleton className="h-2.5 w-12 rounded-full" />
      </div>

      {/* Bottom-left: zoom, reset, fullscreen, and the scale readout. */}
      <div className="glass absolute bottom-4 left-4 z-10 flex items-center gap-px rounded-2xl p-1">
        {[0, 1].map((i) => (
          <div key={i} className="grid size-7 place-items-center">
            <Skeleton className="size-3.5 rounded-md" />
          </div>
        ))}
        <div className="mx-0.5 h-4 w-px bg-border" />
        {[2, 3].map((i) => (
          <div key={i} className="grid size-7 place-items-center">
            <Skeleton className="size-3.5 rounded-md" />
          </div>
        ))}
        <div className="mx-0.5 h-4 w-px bg-border" />
        <div className="px-1.5">
          <Skeleton className="h-2.5 w-7 rounded-full" />
        </div>
      </div>
    </div>
  );
}
