// Types for the direct import of this hook's functions in
// `__tests__/hook-live-changes.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

/** The live change one shell command made, as a key like `gh secret set`, or null. */
export function liveCommandKey(command: unknown): string | null;
/** Every live change one transcript record made, as keys. */
export function liveChanges(entry: unknown): string[];
/** Did this transcript, from `sinceMs` on, change a live system? */
export function sessionChangedLiveSystems(transcriptPath: string, sinceMs?: number): boolean;
/** The first live change at or after `sinceMs` that no record followed, read from `fromByte` on. */
export function liveChangeAfter(transcriptPath: string, fromByte: unknown, sinceMs: number): { at: number | null; scannedTo: number };
