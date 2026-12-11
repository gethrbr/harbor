// Types for the direct import of this hook's functions in
// `__tests__/hook-recall-outcomes.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface RecallOutcomeSummary {
  counts: Record<string, number>;
  total: number;
  malformed: number;
}

export const REDELIVERY_LEAD: string;
export const RECALL_OUTCOMES_PATH: string;
export const RECALL_OUTCOMES: Readonly<Record<string, string>>;
export function wrapRedelivery(block: string): string;
export function priorKnowledge(...lines: string[]): string;
export function setRecallOrigin(origin: unknown): void;
export function recordRecallOutcome(sessionId: unknown, outcome: string, detail?: unknown): void;
export function summarizeRecallOutcomes(path?: string): RecallOutcomeSummary;
export function isUnreachableReason(reason: unknown): boolean;
export function isOutageReason(reason: string): boolean;
export function sessionLastReadUnreachable(sessionId: unknown, path?: string): boolean;
