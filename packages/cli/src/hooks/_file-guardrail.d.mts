// Types for the direct import of this hook's functions in
// `__tests__/hook-file-guardrail.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type FileTool = 'Write' | 'Edit' | 'Read';

export interface FileCandidate {
  id: string;
  tool?: FileTool;
  pathGlob?: string[];
  notPathGlob?: string[];
  targetClass?: string[];
  mode?: string;
  why?: string;
  remedy?: { run: string; does: string };
  program?: string;
  mcpTool?: string;
  mcpApproved?: unknown[];
}

export interface FileCall {
  tool: FileTool;
  path: string;
  cwd?: string;
}

export interface FileStopper extends FileCandidate {
  mode: string;
  targets: string[];
  code: string;
  via: 'file';
  subject: string;
}

export interface FileObservation {
  blocking: FileStopper | null;
  countObserved(): void;
}

export interface SetupRefusal {
  path: string;
  /** `null` for Harbor's own home, which is refused whole. */
  harm: string | null;
}

export const FILE_CANDIDATES: FileCandidate[];

export function normaliseTool(toolName: unknown): FileTool | null;
export function absolutePath(filePath: unknown, cwd: unknown): string;
export function fileMatches(candidate: unknown, call: unknown): boolean;
export function fileCandidatesFor(call: FileCall, candidates?: FileCandidate[]): FileCandidate[];
export function effectiveFileCandidates(candidates?: FileCandidate[], rules?: unknown): FileCandidate[];
export function armedReadRules(originUrl: string): FileCandidate[];
export function harborSetupRefusal(toolName: string, toolInput: unknown, cwd: string): SetupRefusal | null;
export function observeFileWrite(
  toolName: string,
  filePath: string,
  cwd: string,
  sessionId: string,
  originUrl: string,
  options?: { record?: boolean; allowOnce?: boolean },
): FileObservation;
export function observeFileWrites(
  writes: Array<{ toolName: string; filePath: string }>,
  cwd: string,
  sessionId: string,
  originUrl: string,
  options?: { record?: boolean; allowOnce?: boolean },
): FileObservation;
