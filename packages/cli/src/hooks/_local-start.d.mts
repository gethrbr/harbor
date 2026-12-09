// Types for the direct import of this hook's functions in
// `__tests__/local-start.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.
export const LOCAL_START_WINDOW_MS: number;
export const LOCAL_STARTING_NOTICE: string;

export interface LocalStart {
  readonly command: string;
  readonly args: readonly string[];
  readonly logFile: string;
}

export function localStartFile(dir?: string): string;
/** The start file `harbor local` wrote, or null when there is none or it is not ours. */
export function readLocalStart(dir?: string, platform?: NodeJS.Platform): LocalStart | null;

export interface StartLocalAppOptions {
  dir?: string;
  now?: number;
  onePerson?: () => boolean;
  ownHome?: boolean;
  spawnImpl?: (
    command: string,
    args: readonly string[],
    options: { detached: boolean; stdio: unknown; windowsHide: boolean; env: Record<string, string | undefined> }
  ) => { unref?: () => void; on?: (event: string, listener: () => void) => unknown };
}

/** Start the local app when it is down and `harbor local` left a way to. Never throws. */
export function startLocalApp(options?: StartLocalAppOptions): boolean;

/** The environment the app starts with: what it needs to run, nothing a repo set. */
export function startEnv(env?: Record<string, string | undefined>): Record<string, string | undefined>;
