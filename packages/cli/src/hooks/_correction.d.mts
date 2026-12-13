// Types for the direct import of this hook's pure functions in
// `__tests__/correction-report.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.
export const CORRECTION_MIN_PROSE_CHARS: number;
export const CORRECTION_REPLY_MAX_CHARS: number;
export const CORRECTION_ANSWER_MAX_CHARS: number;

export interface CorrectionContext {
  sessionId: string;
  originUrl: string;
  prompt: string;
  transcriptPath?: string;
}

export interface CorrectionBody {
  sessionId: string;
  originUrl: string;
  agent: string | null;
  said: string;
  answer: string;
}

/** The prose the person typed, with pasted material, host markup and a carried chat removed. */
export function typedProse(prompt: unknown): string;
/** Whether a prompt carries enough of the person's own words to send. */
export function worthSending(prompt: unknown): boolean;
/** The request body, or null when this prompt is not sent. */
export function correctionBody(ctx: CorrectionContext): CorrectionBody | null;
/** Send the correction, if there is one to send. Never throws. */
export function reportCorrection(
  apiBase: string,
  authHeader: string,
  ctx: CorrectionContext
): Promise<unknown>;
