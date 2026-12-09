import { cn } from "../../lib/utils";

/**
 * Cursor's mark, for naming the agent a step is about. Path data is Simple
 * Icons (CC0-1.0), the same path gethrbr.com draws in its Works with row
 * (`DrawingKit.tsx` `i-cursor`); the mark itself is Anysphere's trademark.
 * Ink on light, white on Night, as `GitHubIcon` is.
 */
export function CursorIcon({
  className,
  size = 16,
}: {
  className?: string;
  /** Pixels. Set as attributes too: inside another SVG, CSS size is ignored. */
  size?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={cn("size-4", className)}
    >
      <path
        className="fill-neutral-900 dark:fill-white"
        d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"
      />
    </svg>
  );
}
