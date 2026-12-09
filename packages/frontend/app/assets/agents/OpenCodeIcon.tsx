import { cn } from "../../lib/utils";

/**
 * OpenCode's own mark: a tall frame whose lower inner half is filled in grey.
 * Path data is from the official sst/opencode repo (packages/identity/mark.svg
 * and mark-light.svg), without their square backdrop; the mark is its owner's
 * trademark. Ink frame on light, white on Night, each with that file's grey.
 */
export function OpenCodeIcon({
  className,
  size = 16,
}: {
  className?: string;
  /** Pixels. Set as attributes too: inside another SVG, CSS size is ignored. */
  size?: number;
}): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="96 96 320 320"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={cn("size-4", className)}
    >
      <path
        className="fill-[#E6E5E6] dark:fill-[#5A5858]"
        d="M320 224V352H192V224H320Z"
      />
      <path
        className="fill-[#17181C] dark:fill-white"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z"
      />
    </svg>
  );
}
