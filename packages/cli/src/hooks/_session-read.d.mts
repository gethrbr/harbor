// Types for the direct import of this hook's functions in
// `__tests__/hook-session-read.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface SessionScrape {
  ordinals: number[];
  learningRefs: string[];
  mcpServed: Array<{ sessionKey: string; ordinals: number[] }>;
  noiseOrdinals: number[];
  wrongFlags: Array<{ ordinal: number; reason: string }>;
}

export interface PickedTurn {
  typed: string[];
  answers: Array<{ question: string; answer: string }>;
}

export const SECRET_PATTERNS: RegExp[];
/** The text with every known credential replaced by `[REDACTED]`; a non-string comes back as it was. */
export function redactSecrets<T>(text: T): T;
export function isSecretFile(filePath: unknown): boolean;
export function readPreviousTurn(transcriptPath: unknown, currentPrompt: unknown): string;
export function readLastReply(transcriptPath: unknown, maxChars: number): string;
export function turnWords(conversation: unknown): string;
export function readPickedTurn(transcriptPath: unknown): PickedTurn;
/** `null` when the transcript could not be read or understood. */
export function scrapeSessionTranscript(transcriptPath: unknown, finalMessage?: string): SessionScrape | null;
