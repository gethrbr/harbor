/**
 * A finished reply as it was worked: its paragraphs with the tools the agent
 * used between them ("Ran 6 commands"), drawn the way the live answer drew
 * them, so a chat read back shows its work and not only its words. And the
 * quiet line at the foot of a chat for work the agent left running in the
 * background ("Watching in the background: CI checks").
 */
import { cn } from "@/lib/utils";

import type { ThreadBackgroundTask, ThreadStep } from "./model";
import { ReplyMarkdown } from "./reply-markdown";
import { ToolGroup } from "./stream";
import { isHarborSaveTool, shortPath, type ToolStep } from "./stream-model";

/** A reply as drawn: runs of words, and the runs of tools between them. */
export type ReplySegment =
  | { kind: "text"; text: string }
  | { kind: "tools"; steps: ToolStep[] };

/**
 * A reply's words cut where its tools came, tools in a row together. A save to
 * Harbor is left out: the "Harbor learned" line already says what was saved.
 */
export function replySegments(
  text: string,
  steps: readonly ThreadStep[] = [],
): ReplySegment[] {
  const segments: ReplySegment[] = [];
  let from = 0;
  const words = (to: number): void => {
    const piece = text.slice(from, to).trim();
    from = Math.max(from, to);
    if (piece !== "") segments.push({ kind: "text", text: piece });
  };
  steps.forEach((step, index) => {
    if (isHarborSaveTool(step.name)) return;
    words(Math.min(Math.max(step.offset, from), text.length));
    const tool: ToolStep = { index, name: step.name, detail: step.detail };
    const last = segments[segments.length - 1];
    if (last?.kind === "tools") last.steps.push(tool);
    else segments.push({ kind: "tools", steps: [tool] });
  });
  words(text.length);
  return segments;
}

/** A finished reply: its words, and its tools where they came. */
export function ReplyWithSteps({
  text,
  steps,
  className,
}: {
  text: string;
  steps?: readonly ThreadStep[];
  className?: string;
}): React.ReactElement {
  if (!steps || steps.length === 0) {
    return <ReplyMarkdown text={text} className={className} />;
  }
  return (
    <div className="flex flex-col gap-2">
      {replySegments(text, steps).map((segment, index) =>
        segment.kind === "text" ? (
          <ReplyMarkdown
            key={index}
            text={segment.text}
            className={className}
          />
        ) : (
          <ToolGroup key={index} steps={segment.steps} />
        ),
      )}
    </div>
  );
}

/** The most background lines shown; the rest are counted. */
const BACKGROUND_SHOWN = 3;

/** What one piece of background work is doing, in a few words. */
export function backgroundLabel(task: ThreadBackgroundTask): string {
  return task.tool === "Monitor"
    ? "Watching in the background"
    : "Running in the background";
}

/**
 * Work the agent left running when it ended its turn, such as a watch on a
 * pull request's checks: one quiet line each, with a small pulse while it
 * runs. Gone once the agent hears back, or its process ends.
 */
export function BackgroundWork({
  tasks,
}: {
  tasks: readonly ThreadBackgroundTask[];
}): React.ReactElement | null {
  if (tasks.length === 0) return null;
  const shown = tasks.slice(-BACKGROUND_SHOWN);
  const more = tasks.length - shown.length;
  return (
    <div
      data-background-work
      role="status"
      className="mt-3 flex flex-col text-xs leading-5 text-text-tertiary"
    >
      {shown.map((task) => (
        <p
          key={task.id}
          className="flex h-7 min-w-0 items-center gap-2"
          title={task.what}
        >
          <span
            aria-hidden
            className="grid size-5 flex-none place-items-center"
          >
            <span className="size-1.5 rounded-full bg-text-secondary motion-safe:animate-pulse" />
          </span>
          <span className="flex-none text-text-secondary">
            {backgroundLabel(task)}:
          </span>
          <span
            className={cn(
              "min-w-0 truncate",
              task.tool === "Bash" && "font-mono",
            )}
          >
            {task.tool === "Bash" ? shortPath(task.what) : task.what}
          </span>
        </p>
      ))}
      {more > 0 && <p className="ps-7">and {more} more</p>}
    </div>
  );
}
