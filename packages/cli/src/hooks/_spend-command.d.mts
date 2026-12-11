// Types for the direct import of this hook's functions in
// `__tests__/hook-spend-command.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

/** The filesystem as the spend check sees it. */
export interface SpendIo {
  readText(path: string): string | null;
}

export const CLIENT: RegExp;
export const defaultIo: SpendIo;

export function codeCallsClient(code: string): boolean;
/** Why a command spends pay-per-use model budget (`agent-run:codex`, `file:judge.py`), or null. */
export function spendReason(cmd: unknown, cwd: string, io?: SpendIo): string | null;
