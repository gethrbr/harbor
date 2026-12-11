// Types for the direct import of this hook's functions in
// `__tests__/hook-capture-hints.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export const CORRECTION_STRONG_ARMS: readonly string[];
export const CORRECTION_WEAK_ARMS: readonly string[];
export const CORRECTION_RE: RegExp;
export const CORRECTION_MAX_CHARS: number;
export const MAX_CAPTURE_HINTS: number;
export function typedText(blocks: unknown[]): string;
export function isHostLine(said: string): boolean;
export function isHostNotice(text: unknown): boolean;
export function captureHints(transcriptPath: string, root: string, cwd: string, sinceMs?: number): string[];
export function renderCaptureTrigger(hints: unknown, options?: { short?: boolean }): string;
