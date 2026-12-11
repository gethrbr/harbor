// Types for the direct import of this hook's functions in
// `__tests__/hook-context-loss.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface TruncationScan {
  truncated: boolean;
  /** The byte offset to persist for the next scan. */
  offset: number;
  /** The newest compaction time, or null when one could not be read. */
  compactedAt?: string | null;
  /** Keys of `harbor_get_knowledge` answers found in the scanned bytes. */
  servedKeys: string[];
}

/** Whether the transcript gained a compaction boundary since `scanOffset`. Never throws. */
export function scanForContextTruncation(transcriptPath: unknown, scanOffset?: unknown): TruncationScan;
/** `known` with `found` added, newest last, capped at the server's eight. */
export function mergeToolServedKeys(known: unknown, found: unknown): string[];
