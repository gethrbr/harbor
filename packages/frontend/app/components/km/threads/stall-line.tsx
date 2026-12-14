/**
 * The quiet line under an answer that may be stuck (`stall.ts`): how long the
 * agent has printed nothing, with Stop and "Stop and retry". It goes the
 * moment the agent prints again.
 */
import { useEffect, useState } from "react";

import { Hourglass } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { threadsBridge } from "./model";
import { stalledFor, stallLine } from "./stall";
import { type LiveRun, stopAndRetry } from "./use-thread-run";

/** How often the clock looks again while an answer runs, in ms. */
const TICK_MS = 5_000;

const QUIET = "-my-0.5 h-7 flex-none px-2 text-xs text-text-secondary";

/** The time now, again every `TICK_MS` while `on`. */
function useClock(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

export function StallLine({
  run,
  threadId,
  waitingOnYou,
}: {
  run: LiveRun;
  /** The chat the answer runs in: what Stop and "Stop and retry" act on. */
  threadId: string;
  waitingOnYou: boolean;
}): React.ReactElement | null {
  const now = useClock(run.running);
  const [stopping, setStopping] = useState(false);
  const quiet = stalledFor({
    running: run.running,
    heardAt: run.heardAt ?? Date.parse(run.sentAt),
    now,
    waitingOnYou,
    compacting: run.compacting,
    lastPart: run.parts[run.parts.length - 1]?.kind ?? null,
  });
  if (quiet === null) return null;
  const stop = (): void => {
    setStopping(true);
    void threadsBridge()?.stopThread?.(threadId);
  };
  const retry = (): void => {
    setStopping(true);
    stopAndRetry(threadId);
  };
  return (
    <div
      role="status"
      className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-text-tertiary"
    >
      <Hourglass aria-hidden className="size-3 flex-none" />
      <span>{stallLine(quiet)}</span>
      <span className="flex items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={stopping}
          onClick={stop}
          className={QUIET}
        >
          Stop
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={stopping}
          onClick={retry}
          className={cn(QUIET, "text-text-primary")}
        >
          Stop and retry
        </Button>
      </span>
    </div>
  );
}
