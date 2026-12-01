/**
 * A Getting started step's state, as the mark beside its name. Shared by
 * `/start` and the sidebar card so a step reads the same in both.
 *
 * A done step is a solid success circle with the check knocked out in the card
 * colour, so it does not read as one more empty circle. Both colours are
 * tokens, so Night gets its own green and its own card. Todo stays the empty
 * ring, waiting the clock.
 */
import { Check, Clock } from "lucide-react";

import type { GettingStartedStep } from "@/lib/api/getting-started";

export function StepIcon({
  state,
}: {
  state: GettingStartedStep["state"];
}): React.ReactElement {
  if (state === "done") {
    return (
      <span
        data-step-icon="done"
        aria-hidden
        className="mt-0.5 flex size-4 flex-shrink-0 items-center justify-center rounded-full bg-status-success"
      >
        <Check className="size-2.5 text-card" strokeWidth={3.5} />
      </span>
    );
  }
  if (state === "waiting") {
    return (
      <Clock
        data-step-icon="waiting"
        aria-hidden
        className="mt-0.5 size-4 flex-shrink-0 text-text-tertiary"
      />
    );
  }
  return (
    <span
      data-step-icon="todo"
      aria-hidden
      className="mt-1 size-3.5 flex-shrink-0 rounded-full border border-neutral-300"
    />
  );
}
