import { useId } from "react";

import { cn } from "../../lib/utils";

/**
 * Gemini CLI's own mark: a dark rounded square in a blue-to-violet-to-red
 * frame, with a ">" prompt in the same gradient. Traced from the icon in the
 * official google-gemini/gemini-cli repo (packages/vscode-ide-companion/
 * assets/icon.png); the mark is Google's trademark. Its colours are its own,
 * so it reads the same on light and on Night.
 */
export function GeminiIcon({
  className,
  size = 16,
}: {
  className?: string;
  /** Pixels. Set as attributes too: inside another SVG, CSS size is ignored. */
  size?: number;
}): React.ReactElement {
  // Gradient ids must be unique on the page: many logos render at once.
  const id = useId().replace(/:/g, "");
  const frame = `gemini-frame-${id}`;
  const prompt = `gemini-prompt-${id}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={cn("size-4", className)}
    >
      <defs>
        <linearGradient
          id={frame}
          x1="0"
          y1="24"
          x2="24"
          y2="0"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#217BFE" />
          <stop offset="0.35" stopColor="#078EFB" />
          <stop offset="0.65" stopColor="#AC87EB" />
          <stop offset="1" stopColor="#EE4D5D" />
        </linearGradient>
        <linearGradient
          id={prompt}
          x1="7"
          y1="19"
          x2="17"
          y2="9"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#217BFE" />
          <stop offset="0.55" stopColor="#078EFB" />
          <stop offset="1" stopColor="#AC87EB" />
        </linearGradient>
      </defs>
      <rect
        x="0.7"
        y="0.7"
        width="22.6"
        height="22.6"
        rx="3.8"
        fill="#1F1F2E"
        stroke={`url(#${frame})`}
        strokeWidth="1.4"
      />
      <path
        fill={`url(#${prompt})`}
        d="M7.2 5.82 16.8 10.43v3.71L7.2 18.76V16l7.73-3.7L7.2 8.58Z"
      />
    </svg>
  );
}
