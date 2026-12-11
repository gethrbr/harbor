// Types for the direct import of this hook's functions in
// `__tests__/hook-session-work.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export const SHELL_TOOLS: Set<string>;
export const IGNORED_PATH_SEGMENTS: string[];
export const GENERATED_PATH_SEGMENTS: string[];
export const BASH_WRITE: RegExp;
export const CAPTURE_TRIGGER: string;
export const CAPTURE_TRIGGER_SHORT: string;
export function captureBar(): string;
export function entryEditedPaths(entry: unknown): string[];
export function shellCommands(entry: unknown): string[];
export function entryWithinWindow(entry: unknown, sinceMs?: number): boolean;
export function sessionEditedRepoFiles(transcriptPath: unknown, root: string, cwd: string, sinceMs?: number): boolean;
export function sessionRanWritingCommand(transcriptPath: unknown, sinceMs?: number): boolean;
/** Parsed transcript records, Copilot's and Gemini's in Claude's shape. */
export function transcriptEntries(transcriptPath: unknown): Generator<unknown, void, undefined>;
