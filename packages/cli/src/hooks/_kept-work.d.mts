// Types for the direct import of `_kept-work.mjs` in `commands/thread.ts`,
// `commands/thread-compactions.ts` and the tests. The hook is hand-written JavaScript (see
// tsconfig.hooks.json); this file is type-only, never emitted, never shipped.

/** One step of the agent's own plan (its to-do list). */
export interface PlanItem {
  text: string;
  done: boolean;
}

/** What a transcript says about the work: the last plan, the files changed, the person's asks. */
export interface KeptWork {
  plan: PlanItem[] | null;
  /** In the order first touched, as the agent named them. */
  files: string[];
  /** The person's last asks, oldest first, at most `KEPT_ASKS`. */
  asks: string[];
  /** How many asks the read saw in all. */
  askCount: number;
}

export interface WorkTally {
  line(line: string): void;
  done(): KeptWork;
}

export const KEPT_TAG: string;
export const PLAN_ITEMS: number;
export const PLAN_ITEM_CHARS: number;
export const KEPT_ASKS: number;
export const ASK_CHARS: number;
export const KEPT_BLOCK_MAX: number;
export const KEPT_TAIL_BYTES: number;

export function planFromInput(input: unknown): PlanItem[] | null;
export function planFromEntry(entry: unknown): PlanItem[] | null;
export function planFromLine(line: string): PlanItem[] | null;
export function workTally(): WorkTally;
export function readTail(path: string, maxBytes?: number): string | null;
export function readKeptWork(transcriptPath: string, options?: { maxBytes?: number }): KeptWork | null;
export function planProgress(plan: readonly PlanItem[] | null): { done: number; total: number; next: string | null };
export function keptAfterCompactBlock(work: KeptWork | null, where?: { cwd?: string }): string | null;
