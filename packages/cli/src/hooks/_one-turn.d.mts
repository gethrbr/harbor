// Types for the direct import of `_one-turn.mjs` in the tests. The hook is hand-written
// JavaScript (see tsconfig.hooks.json); this file is type-only, never emitted, never shipped.

/** The switch Harbor Code sets (`ONE_TURN_ENV` in the desktop's thread-runs.ts). */
export declare const ONE_TURN_ENV: 'HARBOR_ONE_TURN';

/** What an agent whose commands end with its answer is told on every prompt, or null. */
export declare function oneTurnBlock(env?: NodeJS.ProcessEnv): string | null;
