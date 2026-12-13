/**
 * How full the chat's context is, as a small ring and a percent at the end of
 * the box's property row, the way agent apps show it. The figure is the last
 * model call's (`ThreadContext`), read again when a run ends. The mark is a
 * filled wedge in an outlined disc, a gauge: a thin arc on a faint track read
 * as a loading spinner. Past 80% the mark and its number take the warning
 * colour. Nothing shows while the
 * model's window is not known.
 */
import { KM_FOCUS } from "@/components/km/parts";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import {
  CONTEXT_WARN_SHARE,
  contextShare,
  type ThreadContext,
  tokensLabel,
} from "./model";

const RING_SIZE = 14;
const RING_STROKE = 1.25;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
/** The wedge: a circle at half the fill radius stroked its full width. */
const WEDGE_RADIUS = (RING_RADIUS - 1.5) / 2;
const WEDGE_LENGTH = 2 * Math.PI * WEDGE_RADIUS;

/** "Context: 84K of 200K tokens used. ..." The meter's tooltip. */
export function contextTooltip(context: ThreadContext): string | null {
  if (context.window === null) return null;
  return `Context used: ${tokensLabel(context.used)} of ${tokensLabel(context.window)} tokens. The agent compacts or forgets older parts as it fills.`;
}

export function ContextMeter({
  context,
  className,
}: {
  context: ThreadContext | null | undefined;
  className?: string;
}): React.ReactElement | null {
  const share = contextShare(context);
  if (share === null || !context) return null;
  const percent = Math.round(share * 100);
  const warn = share > CONTEXT_WARN_SHARE;
  const tip = contextTooltip(context);
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={tip ?? `Context ${percent}% used`}
            className={cn(
              "inline-flex h-[26px] flex-none cursor-default select-none items-center rounded-md px-1.5 outline-none",
              KM_FOCUS,
              className,
            )}
          >
            <span
              role="meter"
              aria-label="Context used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-valuetext={tip ?? `${percent}%`}
              className={cn(
                "inline-flex items-center gap-[5px] text-2xs tabular-nums",
                warn ? "text-status-warning" : "text-text-tertiary",
              )}
            >
              <svg
                aria-hidden
                width={RING_SIZE}
                height={RING_SIZE}
                viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
                className="-rotate-90"
              >
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={RING_STROKE}
                />
                <circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={WEDGE_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={WEDGE_RADIUS * 2}
                  strokeDasharray={`${WEDGE_LENGTH * share} ${WEDGE_LENGTH}`}
                />
              </svg>
              {percent}%
            </span>
          </button>
        </TooltipTrigger>
        {tip && (
          <TooltipContent className="max-w-[260px]">{tip}</TooltipContent>
        )}
      </Tooltip>
    </TooltipProvider>
  );
}
