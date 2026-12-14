/**
 * A run that may be stuck: the agent has printed nothing for a while. The
 * chat then shows one quiet line with Stop and "Stop and retry", and the line
 * goes the moment the agent prints again.
 *
 * "Printed" is anything at all: words, a tool, an approval, and the desktop
 * app's `alive` event, which says the agent wrote output the chat does not
 * show (thinking, a sub-agent). Quiet is fine while a card waits for you, and
 * a tool may run long on its own (a test suite, a build): the app is not told
 * when a tool ends, so after a tool the line waits much longer.
 */
import type { LivePart } from "./use-thread-run";

/** No output this long, with no tool started last, may mean stuck. */
export const STALL_MS = 90_000;
/** No output this long after a tool started: it may still be running. */
export const STALL_AFTER_TOOL_MS = 10 * 60_000;

export interface StallInput {
  running: boolean;
  /** When the agent last printed anything, or the send when it has not yet, epoch ms. */
  heardAt: number;
  now: number;
  /** Claude Code is compacting the chat: quiet until the summary is written. */
  compacting?: boolean;
  /** An approval card waits on the person: the quiet is theirs. */
  waitingOnYou: boolean;
  /** What the agent did last, in the chat: a tool started last may still run. */
  lastPart: LivePart["kind"] | null;
}

/** How long the run has been quiet when that may mean stuck, in ms; null when it is fine. */
export function stalledFor(input: StallInput): number | null {
  if (!input.running || input.waitingOnYou) return null;
  const quiet = input.now - input.heardAt;
  // A chat compacting prints nothing until its summary is written, minutes on a long one.
  const limit =
    input.lastPart === "tool" || input.compacting === true
      ? STALL_AFTER_TOOL_MS
      : STALL_MS;
  return quiet >= limit ? quiet : null;
}

/** The line in the chat: "No output for 2 minutes. It may be stuck." */
export function stallLine(quietMs: number): string {
  const minutes = Math.max(1, Math.round(quietMs / 60_000));
  return `No output for ${minutes} minute${minutes === 1 ? "" : "s"}. It may be stuck.`;
}
