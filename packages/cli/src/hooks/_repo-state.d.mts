// Types for the direct import of this hook's functions in
// `__tests__/hook-repo-state.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export const TOOL_MISS_BACKOFF: number;
export const TOOL_MISS_PAUSE: number;

/** Files `path` under `originUrl` in `repos.json`; whether it wrote. Never throws. */
export function noteCheckout(originUrl: string | null | undefined, path: unknown, knownOrigins?: Set<string>): boolean;
export function firedKeysPathFor(sessionId: unknown): string;
/** Claims `key` for the session; false when it was already claimed. */
export function claimFiredKey(sessionId: string, key: string): boolean;
export function noteToolLookup(sessionId: string, served: boolean): void;
/** True when this lookup falls in a pause, and then it counts against the pause. */
export function toolLookupPaused(sessionId: string, key: string): boolean;
