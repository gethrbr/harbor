import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Says why a button is disabled. A disabled button takes no pointer events
 * (stock shadcn), so the tooltip sits on a focusable wrapper around it, the
 * way shadcn's docs show it. With no reason, the button is returned as is.
 */
export function WhyDisabled({
  reason,
  children,
}: {
  reason: string | null | undefined;
  children: React.ReactElement;
}): React.ReactElement {
  if (!reason) return children;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the
              disabled button inside cannot take focus, so the wrapper does,
              which is how a keyboard user reaches the reason. */}
          <span tabIndex={0} data-reason={reason} className="inline-flex">
            {children}
          </span>
        </TooltipTrigger>
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
