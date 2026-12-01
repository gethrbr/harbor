/**
 * Zoom, fit, and how far in you are: the one floating zoom control both
 * canvases draw, on the same glass as every other floating control.
 *
 * `/distribution` and `/graph` share the look and the labels here, and each
 * canvas wires its own zoom into them (they cannot share a zoom
 * implementation: one reads React Flow's viewport, the other is a 2D canvas).
 * The percentage says whether a field is sparse or just zoomed out.
 *
 * It does not position itself, so it never stacks on a corner or rail the
 * caller shares with other chrome.
 */
import { Focus, Minus, Plus } from "lucide-react";

import { cn } from "@/lib/utils";

interface ZoomClusterProps {
  /** The current scale, 1 = 100%. */
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  /** More controls after Fit, each a `ZoomClusterButton` (the graph's full
   *  screen toggle). They share Fit's group, before the readout. */
  children?: React.ReactNode;
  className?: string;
}

export function ZoomCluster({
  zoom,
  onZoomIn,
  onZoomOut,
  onFit,
  children,
  className,
}: ZoomClusterProps): React.ReactElement {
  return (
    <div
      className={cn(
        "glass flex items-center gap-px rounded-2xl p-1",
        className,
      )}
    >
      <ZoomClusterButton label="Zoom in" onClick={onZoomIn}>
        <Plus />
      </ZoomClusterButton>
      <ZoomClusterButton label="Zoom out" onClick={onZoomOut}>
        <Minus />
      </ZoomClusterButton>
      <Divider />
      <ZoomClusterButton label="Fit to view" onClick={onFit}>
        <Focus />
      </ZoomClusterButton>
      {children}
      <Divider />
      <span
        data-testid="canvas-zoom-level"
        className="px-1.5 font-mono text-2xs tabular-nums text-text-tertiary"
      >
        {Math.round(zoom * 100)}%
      </span>
    </div>
  );
}

interface ZoomClusterButtonProps {
  /** What the button does. Icon-only, so this is its whole name. */
  label: string;
  onClick: () => void;
  /** For a toggle (full screen): announced as pressed or not. */
  pressed?: boolean;
  children: React.ReactNode;
}

export function ZoomClusterButton({
  label,
  onClick,
  pressed,
  children,
}: ZoomClusterButtonProps): React.ReactElement {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      // Apple's guidance: the press is felt on pointer-DOWN. A plain `<button>` can
      // carry the transform safely; nothing measures this element's geometry.
      className="grid size-7 place-items-center rounded-lg text-text-tertiary transition-[color,background-color,transform] duration-press ease-apple hover:bg-neutral-100/60 hover:text-text-primary active:scale-90 motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3.5"
    >
      {children}
    </button>
  );
}

function Divider(): React.ReactElement {
  return <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />;
}
