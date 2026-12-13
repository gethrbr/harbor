/**
 * The quiet strip just above the reply box while something in the chat is
 * still running: its subagents ("2 agents working: Build the capture rig,
 * ..."), and the work it left in the background ("Watching in the
 * background: gh pr checks 289"). The answer itself is not said here: its
 * "Thinking" line in the chat already carries the clock.
 * Each part is its own button that scrolls the chat to where that work is
 * drawn and briefly lights it, so work still going is never lost to a scroll.
 * One 28px line whatever it says, so a change of words never moves the box.
 */
import { Fragment } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { LoaderCircle } from "lucide-react";

import { cn } from "@/lib/utils";

import { CROSSFADE, STEP } from "./chat-motion";
import type { ThreadBackgroundTask, ThreadSubagent } from "./model";
import { backgroundLabel } from "./reply-steps";
import { shortPath } from "./stream-model";

/** Where a part of the strip takes you in the chat. */
export type RunningTarget = "answer" | "agents" | "background";

/** One part of the strip: where it jumps, and its words. */
export interface RunningPart {
  readonly target: RunningTarget;
  readonly label: string;
}

/** What is running in a chat now, as the strip reads it. */
export interface RunningNow {
  /** The chat's subagents; only the running ones are said. */
  readonly agents: readonly ThreadSubagent[];
  /** Work left running in the background. */
  readonly background: readonly ThreadBackgroundTask[];
}

/** "1 agent" or "3 agents". */
function agentsWord(count: number): string {
  return count === 1 ? "1 agent" : `${count} agents`;
}

/** A background task's words, a command shortened the way its chat line shortens it. */
function taskWhat(task: ThreadBackgroundTask): string {
  return task.tool === "Bash" ? shortPath(task.what) : task.what;
}

/** The background part's lead: one task says what it does, several say how many. */
function backgroundLead(tasks: readonly ThreadBackgroundTask[]): string {
  if (tasks.length === 1) return backgroundLabel(tasks[0]);
  if (tasks.every((task) => task.tool === "Monitor")) {
    return `Watching ${tasks.length} in the background`;
  }
  return `${tasks.length} tasks in the background`;
}

/** The strip's parts, in the order they show; empty when nothing runs. */
export function runningParts(now: RunningNow): RunningPart[] {
  const parts: RunningPart[] = [];
  const working = now.agents.filter((agent) => agent.status === "running");
  if (working.length > 0) {
    const head = `${agentsWord(working.length)} working`;
    parts.push({
      target: "agents",
      label: `${head}: ${working.map((agent) => agent.description).join(", ")}`,
    });
  }
  if (now.background.length > 0) {
    const head = backgroundLead(now.background);
    parts.push({
      target: "background",
      label: `${head}: ${now.background.map(taskWhat).join(", ")}`,
    });
  }
  return parts;
}

/** How long a jumped-to place stays lit. */
const SPOTLIGHT_MS = 1400;

/**
 * Scroll the chat to an element and light it for a moment (`[data-spotlight]`
 * in stream.css). Smooth unless motion is reduced.
 */
export function spotlight(element: HTMLElement, reduced: boolean): void {
  element.scrollIntoView({
    behavior: reduced ? "auto" : "smooth",
    block: "nearest",
  });
  element.removeAttribute("data-spotlight");
  // A fresh frame restarts the fade when the same place is jumped to twice.
  void element.offsetWidth;
  element.setAttribute("data-spotlight", "");
  window.setTimeout(
    () => element.removeAttribute("data-spotlight"),
    SPOTLIGHT_MS,
  );
}

/**
 * Where a target is drawn in the chat, or null when it is not drawn (a turn
 * cut off the top, a background line hidden under the live answer).
 */
export function targetIn(
  root: ParentNode,
  target: RunningTarget,
  agents: readonly ThreadSubagent[],
): HTMLElement | null {
  if (target === "agents") {
    for (const agent of agents) {
      if (agent.status !== "running") continue;
      const row = root.querySelector<HTMLElement>(
        `[data-subagent="${CSS.escape(agent.id)}"]`,
      );
      const block = row?.closest<HTMLElement>("section") ?? row;
      if (block) return block;
    }
    return null;
  }
  if (target === "background") {
    return root.querySelector<HTMLElement>("[data-background-work]");
  }
  return root.querySelector<HTMLElement>("[data-live-answer]");
}

/** The strip; nothing while nothing runs. */
export function RunningStrip({
  now: running,
  onJump,
}: {
  now: RunningNow;
  /** Take the chat to where a part's work is drawn. */
  onJump: (target: RunningTarget) => void;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const parts = runningParts(running);
  const shown = parts.length > 0;
  return (
    <AnimatePresence initial={false}>
      {shown && (
        <motion.div
          key="running"
          data-running-strip
          initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
          animate={reduced ? { opacity: 1 } : { opacity: 1, height: "auto" }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
          transition={reduced ? CROSSFADE : STEP}
          className="overflow-hidden"
        >
          <div className="pb-1.5">
            <div
              role="group"
              aria-label="Running now"
              className="flex h-7 min-w-0 items-center gap-1.5 rounded-lg border-[0.5px] border-border bg-muted px-2 text-xs leading-5 text-text-secondary"
            >
              <LoaderCircle
                aria-hidden
                className="stream-spin size-3 flex-none text-text-tertiary"
              />
              {parts.map((part, index) => (
                <Fragment key={part.target}>
                  {index > 0 && (
                    <span aria-hidden className="flex-none text-text-tertiary">
                      ·
                    </span>
                  )}
                  <button
                    type="button"
                    data-running-part={part.target}
                    onClick={() => onJump(part.target)}
                    className={cn(
                      // Left-aligned, and focus shows as the words lighting up:
                      // a ring here was clipped unevenly by the strip.
                      "min-w-0 flex-1 truncate px-0.5 text-left transition-colors duration-fast hover:text-text-primary focus-visible:text-text-primary focus-visible:underline focus-visible:outline-none",
                    )}
                  >
                    {part.label}
                  </button>
                </Fragment>
              ))}
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
