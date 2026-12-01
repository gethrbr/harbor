/**
 * Getting started: the checklist's entry point, a card pinned above the footer
 * on every route. The count covers part one only; Go further is never counted.
 * Folded, it shows progress and the next step; pressed, it lists the steps,
 * each linking to `/start`.
 *
 * It stays until 4 of 4 or the person's Hide on `/start`, both latched per
 * workspace in `User.preferences.gettingStarted` by `useGettingStarted`.
 * It lives outside `SidebarContent` so a long Spaces list cannot push it below
 * the fold. Flat: a hairline, never a shadow (`no-drop-shadows.test.ts`).
 */
import { useEffect, useId, useRef, useState } from "react";

import { ChevronRight, X } from "lucide-react";
import { Link } from "react-router";

import { StepIcon } from "@/components/getting-started/step-icon";
import {
  gettingStartedStepTitle,
  startStepHref,
} from "@/components/getting-started/step-titles";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  useGettingStarted,
  visibleGettingStartedSteps,
  type GettingStartedStep,
} from "@/lib/api/getting-started";
import { FIRST_RUN_PATH } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

const PRESS =
  "transition-[background-color,transform] duration-fast ease-apple hover:bg-neutral-100/60 active:scale-[0.99] motion-reduce:active:scale-100";

const FOCUS =
  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring";

export function NavGettingStarted(): React.ReactElement | null {
  const { visible, data } = useGettingStarted();
  const [open, setOpen] = useState(false);
  const [furtherOpen, setFurtherOpen] = useState(false);
  const panelId = useId();
  /*
    Folding and unfolding swap which button exists, so focus would fall to
    <body> on every press. It follows the press instead: to the X when the
    card opens, back to the card when it folds. Not on mount: the card must
    never pull focus out of the page on its own.
  */
  const toggled = useRef(false);
  const foldButton = useRef<HTMLButtonElement>(null);
  const unfoldButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!toggled.current) return;
    (open ? foldButton : unfoldButton).current?.focus();
  }, [open]);
  const toggle = (next: boolean) => {
    toggled.current = true;
    setOpen(next);
  };
  // Escape folds the open card from anywhere inside it. A listener on the
  // panel rather than `onKeyDown`, which a11y lint reserves for controls.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = panel.current;
    if (!open || !node) return;
    const foldOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      toggled.current = true;
      setOpen(false);
    };
    node.addEventListener("keydown", foldOnEscape);
    return () => node.removeEventListener("keydown", foldOnEscape);
  }, [open]);

  if (!visible || !data) return null;

  // The SAME count the page renders, from the same helper: part one only, so
  // a rail that disagreed with the page's "n of 4" would be the drift
  // `context-inbox-count.ts` names in one line.
  const { steps, doneCount, total } = visibleGettingStartedSteps(data);
  const working = steps.filter((step) => step.part === "working");
  const further = steps.filter((step) => step.part === "further");
  const next = working.find((step) => step.state !== "done");
  const progress = total === 0 ? 0 : (doneCount / total) * 100;
  const counted = `${doneCount} of ${total} done`;

  return (
    <div className="px-2 pb-2">
      <section
        aria-label="Getting started"
        className="overflow-hidden rounded-xl border border-sidebar-border bg-card"
      >
        {open ? (
          <div
            className="flex max-h-[min(60vh,520px)] flex-col gap-3 overflow-y-auto p-3 duration-fast ease-apple animate-in fade-in-0 motion-reduce:animate-none"
            id={panelId}
            ref={panel}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-text-primary">
                Getting started
              </span>
              <Button
                aria-controls={panelId}
                aria-expanded
                aria-label="Fold Getting started"
                className="-my-1 -mr-1.5"
                onClick={() => toggle(false)}
                ref={foldButton}
                size="icon-sm"
                variant="ghost"
              >
                <X />
              </Button>
            </div>
            <Bar counted={counted} progress={progress} />
            <StepGroup open steps={working} title="Get Harbor working" />
            {further.length > 0 && (
              <StepGroup
                onToggle={() => setFurtherOpen((was) => !was)}
                open={furtherOpen}
                steps={further}
                title="Go further"
              />
            )}
            <Link
              className={cn(
                "flex items-center gap-1 self-start rounded-md text-xs text-text-secondary hover:text-text-primary",
                FOCUS,
              )}
              to={FIRST_RUN_PATH}
            >
              Open the checklist
              <ChevronRight aria-hidden className="size-3.5" />
            </Link>
          </div>
        ) : (
          <button
            aria-controls={panelId}
            aria-expanded={false}
            className={cn(
              "group flex w-full flex-col gap-2 p-3 text-left",
              PRESS,
              FOCUS,
            )}
            onClick={() => toggle(true)}
            ref={unfoldButton}
            type="button"
          >
            <span className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-text-primary">
                Getting started
              </span>
              {/* The affordance leans toward where the press is going. */}
              <ChevronRight
                aria-hidden
                className="size-4 text-text-tertiary transition-transform duration-fast ease-apple group-hover:translate-x-0.5 motion-reduce:transition-none"
              />
            </span>
            <span className="truncate text-xs tabular-nums text-text-tertiary">
              {counted}
              {next && ` · Next: ${gettingStartedStepTitle(next.id, true)}`}
            </span>
            <Progress
              aria-label={counted}
              className="h-1"
              indicatorClassName="bg-status-success"
              value={progress}
            />
          </button>
        )}
      </section>
    </div>
  );
}

/**
 * Green, as on `/start`: the filled part is the part you have done, so it
 * should not wear the colour of "click me".
 */
function Bar({ counted, progress }: { counted: string; progress: number }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs tabular-nums text-text-tertiary">{counted}</span>
      <Progress
        aria-label={counted}
        className="h-1"
        indicatorClassName="bg-status-success"
        value={progress}
      />
    </div>
  );
}

/**
 * A titled list of steps. Part one is always open (it is the point of the
 * card); Go further folds, and folded by default, so it waits to be asked like
 * it does on `/start`. A group with `onToggle` is the one that folds.
 */
function StepGroup({
  title,
  steps,
  open,
  onToggle,
}: {
  title: string;
  steps: GettingStartedStep[];
  open: boolean;
  onToggle?: () => void;
}) {
  const listId = useId();
  const heading = (
    <span className="text-2xs font-medium uppercase tracking-[0.06em] text-text-tertiary">
      {title}
    </span>
  );

  return (
    <div className="flex flex-col gap-1">
      {onToggle ? (
        <button
          aria-controls={listId}
          aria-expanded={open}
          className={cn(
            "-mx-1 flex items-center justify-between rounded-md px-1 py-0.5 text-left hover:bg-neutral-100/60",
            FOCUS,
          )}
          onClick={onToggle}
          type="button"
        >
          {heading}
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3.5 text-text-tertiary transition-transform duration-fast ease-collapse motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </button>
      ) : (
        <div className="py-0.5">{heading}</div>
      )}
      {open && (
        <ul className="flex flex-col" id={listId}>
          {steps.map((step) => {
            const done = step.state === "done";
            return (
              <li key={step.id}>
                <Link
                  className={cn(
                    "-mx-1.5 flex items-start gap-2 rounded-lg px-1.5 py-1.5 text-xs",
                    PRESS,
                    FOCUS,
                  )}
                  to={startStepHref(step.id)}
                >
                  <StepIcon state={step.state} />
                  {/* A tick, not a strike-through: a struck line reads as
                      cancelled. Done steps only step back. */}
                  <span
                    className={cn(
                      "min-w-0 flex-1 leading-5",
                      done ? "text-text-tertiary" : "text-text-primary",
                    )}
                  >
                    {gettingStartedStepTitle(step.id)}
                    {done && <span className="sr-only">, done</span>}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
