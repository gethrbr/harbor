// Types for the direct import of this hook's functions in
// `__tests__/hook-lookup.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export const LOOKUP_LIMITS: Readonly<{
  STOPLIST_SESSIONS: number;
  MAX_LOOKUPS_PER_SESSION: number;
  LOOKUP_MISS_BACKOFF: number;
  MAX_TERMS_PER_LOOKUP: number;
}>;

export function termsFromPattern(pattern: unknown): string[];
export function patternFromSearchArgv(program: string, argv: readonly string[]): string | null;
export function lookupTermsFromCommand(command: unknown, cwd: string): string[];
export function termStillRare(term: string, sessionId: string): boolean;
export function claimLookup(sessionId: string, term: string): boolean;
export function noteLookup(sessionId: string, served: boolean): void;
