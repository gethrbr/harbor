import { useId } from "react";

import { cn } from "../../lib/utils";

/**
 * Antigravity's own mark: an arch in Google's colours. The arch is the path in
 * the official favicon (antigravity.google/favicon.svg); its blurred colour
 * fields are drawn as one gradient, so the mark stays crisp at 14 to 20 px. The
 * mark is Google's trademark. Its colours are its own, so it reads the same on
 * light and on Night.
 */
export function AntigravityIcon({
  className,
  size = 16,
}: {
  className?: string;
  /** Pixels. Set as attributes too: inside another SVG, CSS size is ignored. */
  size?: number;
}): React.ReactElement {
  // Gradient ids must be unique on the page: many logos render at once.
  const fill = `antigravity-fill-${useId().replace(/:/g, "")}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="10 12 92 92"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={cn("size-4", className)}
    >
      <defs>
        <linearGradient
          id={fill}
          x1="14"
          y1="20"
          x2="98"
          y2="96"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#00B95C" />
          <stop offset="0.3" stopColor="#FBBC04" />
          <stop offset="0.5" stopColor="#FC413D" />
          <stop offset="0.75" stopColor="#749BFF" />
          <stop offset="1" stopColor="#3186FF" />
        </linearGradient>
      </defs>
      <path
        d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"
        fill={`url(#${fill})`}
      />
    </svg>
  );
}
