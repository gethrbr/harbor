/**
 * A write button in a plain browser: it stays where it is, turned off, and
 * says why on hover ("Changing files needs the Harbor desktop app"). A
 * disabled button takes no pointer events, so the tooltip sits on a span
 * around it. Inside the desktop app it is the button alone.
 */
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

import { OPEN_IN_APP_HINT } from "./bridge";

export function LockedHint({
  locked,
  className,
  hint = OPEN_IN_APP_HINT,
  children,
}: {
  locked: boolean;
  className?: string;
  /** Why it is off, when it is not about changing files. */
  hint?: string;
  children: React.ReactElement;
}): React.ReactElement {
  if (!locked) return children;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={className ?? "inline-flex"}>{children}</span>
        </TooltipTrigger>
        <TooltipContent className="max-w-[260px] text-xs">
          {hint}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
