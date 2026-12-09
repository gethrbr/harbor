import { cn } from "../../lib/utils";

/**
 * OpenCode's mark, for naming the agent: its square block, a frame with the
 * lower half filled, drawn here in ink. The mark is Anomaly's trademark. Ink on
 * light, white on Night, as `CursorIcon` is.
 */
export function OpenCodeIcon({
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
        fillRule="evenodd"
        d="M3 2h18v20H3V2Zm3 3v14h12V5H6Zm2 7h8v5H8v-5Z"
      />
    </svg>
  );
}
