/**
 * Under a chat whose last answer ran in plan mode and ended with a plan: the
 * plan, and two answers. "Build this" moves the box to Edit here and sends
 * "Go ahead with the plan." (the page does it, on `BUILD_PLAN_EVENT`); "Keep
 * planning" puts the cursor back in the box, still in plan mode.
 *
 * The plan's words show here when the agent handed it over through a tool of
 * its own (Claude Code), since the chat's words do not carry it; a plan
 * written as the answer itself is already in the chat, so the card points to it.
 */
import { motion, useReducedMotion } from "framer-motion";
import { Hammer, ListChecks } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { CROSSFADE, MESSAGE } from "./chat-motion";
import { agentName } from "./model";
import { BUILD_PLAN_EVENT, clearPlan, usePlan } from "./plans";
import { ReplyMarkdown } from "./reply-markdown";
import { focusReplyBox } from "./use-thread-keys";

const PLAN_TEXT = cn(
  "break-words text-sm leading-6 text-text-primary",
  "[&_li]:mb-1 [&_ol]:mb-3 [&_ol]:list-decimal [&_ol]:ps-5 [&_p:last-child]:mb-0 [&_p]:mb-3 [&_strong]:font-semibold [&_ul]:mb-3 [&_ul]:list-disc [&_ul]:ps-5",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs",
  "[&_h1]:mb-1.5 [&_h1]:font-semibold [&_h2]:mb-1.5 [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:font-semibold",
);

const BUTTON = cn(
  "inline-flex h-7 select-none items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none transition-[background-color,transform] duration-press motion-safe:active:scale-[0.97]",
  KM_FOCUS,
);

export function PlanCard({
  threadId,
}: {
  threadId: string;
}): React.ReactElement | null {
  const plan = usePlan(threadId);
  const reduced = useReducedMotion() ?? false;
  if (!plan) return null;
  const agent = agentName(plan.vendor);
  return (
    <motion.section
      aria-label="Proposed plan"
      className="mt-4 rounded-3xl border border-border bg-muted/50"
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? CROSSFADE : MESSAGE}
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <ListChecks aria-hidden className="size-3.5 text-text-tertiary" />
        <h3 className="text-xs font-medium text-text-primary">
          {plan.fromTool ? `${agent}'s plan` : `${agent} proposed a plan above`}
        </h3>
      </header>
      {plan.fromTool && (
        <div className="quiet-scrollbar mx-3.5 mt-2 max-h-[22rem] overflow-y-auto">
          <ReplyMarkdown text={plan.text} className={PLAN_TEXT} />
        </div>
      )}
      <div className="flex items-center gap-1.5 px-3 pb-3 pt-3">
        <button
          type="button"
          onClick={() =>
            window.dispatchEvent(
              new CustomEvent(BUILD_PLAN_EVENT, { detail: threadId }),
            )
          }
          title="Switch to Edit here and tell the agent to go ahead"
          className={cn(
            BUTTON,
            "bg-text-primary text-background hover:bg-text-primary/90",
          )}
        >
          <Hammer aria-hidden className="size-3.5" />
          Build this
        </button>
        <button
          type="button"
          onClick={() => {
            clearPlan(threadId);
            focusReplyBox();
          }}
          className={cn(
            BUTTON,
            "text-text-secondary hover:bg-text-primary/[0.06] hover:text-text-primary",
          )}
        >
          Keep planning
        </button>
      </div>
    </motion.section>
  );
}
