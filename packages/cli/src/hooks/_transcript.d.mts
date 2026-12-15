// Types for the direct import of this hook's functions in
// `__tests__/hook-transcript.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export const COPILOT_TOOL_NAMES: Record<string, string>;
export const CONVERSATION_PROMPTS: number;
export function copilotRecordAsClaude(record: unknown): Record<string, unknown> | null;
export function geminiRecordAsClaude(record: unknown): Record<string, unknown> | null;
export function antigravityRecordAsClaude(record: unknown): Record<string, unknown> | null;
/** Throws on a line that is not JSON, as `JSON.parse` does. */
export function parseTranscriptLine(line: string): unknown;
export function repoFileChangedSince(root: unknown, sinceMs: unknown): boolean;
export function sessionDidRepoWork(transcriptPath: string, root: string, cwd: string, sinceMs?: number): boolean;
export function personPrompt(entry: unknown): string | null;
export function sessionHeldConversation(transcriptPath: string, sinceMs?: number): boolean;
