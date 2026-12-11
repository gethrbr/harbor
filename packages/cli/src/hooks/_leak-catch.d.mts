// Types for the direct import of this hook's functions in
// `__tests__/hook-leak-catch.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface LeakInput {
  toolName: string;
  toolInput: unknown;
  toolResponse: unknown;
  cwd: string;
  originUrl: string;
}

export interface Leak {
  rule: { id: string };
  path: string;
}

/** The values in a secrets file that would give it away if printed. */
export function secretValues(text: string, isDotenv: boolean): string[];
/** The guarded secrets a tool call's output gave away, one per file. Never throws. */
export function leakedSecrets(input: LeakInput): Leak[];
