/**
 * Fan-out primitives for the surfaces that write N rows from one gesture.
 *
 * Used instead of `Promise.all`, which rejects on the first failure: a
 * partially applied batch would report total failure, skip `onSuccess` and
 * cache invalidation, and show "failed" beside rows that were written.
 *
 * A batch that cannot report "17 written, 2 failed" has no honest toast, so
 * the summary lives here beside the runner rather than at each call site.
 */

export interface SettledBatch {
  readonly succeeded: number;
  readonly failed: number;
  /** First rejection, for logging. Never rendered - server text is not UI copy. */
  readonly firstError?: unknown;
}

/**
 * Run every task, then report. Unlike `Promise.all` this never short-circuits,
 * so the caller always learns how much landed.
 */
export async function settleAll(
  tasks: ReadonlyArray<() => Promise<unknown>>,
): Promise<SettledBatch> {
  const results = await Promise.allSettled(tasks.map((run) => run()));
  const rejected = results.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  return {
    succeeded: results.length - rejected.length,
    failed: rejected.length,
    ...(rejected.length > 0 ? { firstError: rejected[0].reason } : {}),
  };
}

/** Merge the per-family results of one fan-out into a single verdict. */
export function mergeBatches(parts: ReadonlyArray<SettledBatch>): SettledBatch {
  const failedPart = parts.find((p) => p.firstError !== undefined);
  return {
    succeeded: parts.reduce((sum, p) => sum + p.succeeded, 0),
    failed: parts.reduce((sum, p) => sum + p.failed, 0),
    ...(failedPart ? { firstError: failedPart.firstError } : {}),
  };
}

export type BatchTone = "success" | "error" | "info";

export interface BatchSummary {
  readonly text: string;
  readonly tone: BatchTone;
}

/**
 * One sentence for one gesture.
 *
 * `failed` keeps its own clause rather than being folded into `written`, so a
 * count never reads as done when it is not.
 */
export function summarizeBatch(input: {
  verb: string;
  written: number;
  failed: number;
}): BatchSummary {
  const clauses: string[] = [];
  if (input.written > 0) clauses.push(`${input.verb} ${input.written}`);
  if (input.failed > 0) clauses.push(`${input.failed} failed`);

  if (clauses.length === 0) return { text: "Nothing to do", tone: "info" };

  const tone: BatchTone =
    input.failed > 0 ? "error" : input.written > 0 ? "success" : "info";
  return { text: clauses.join(" · "), tone };
}
