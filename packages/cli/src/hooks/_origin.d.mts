// Types for the direct import of this hook's functions in
// `__tests__/hook-origin.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export const OUTSIDE_REPOS_ORIGIN: string;
export const LOCAL_REPO_HOST: string;

export function gitOrigin(cwd: string): string | null;
export function localRepoKey(cwd: string): string;
export function sessionOrigin(cwd: string, origins?: Set<string>): string;
export function guardOrigin(cwd: string, origins?: Set<string>): string;
export function isHomeFolder(cwd: unknown): boolean;
export function placeOf(originUrl: string, preposition?: string): string;
export function gitRoot(cwd: string): string | null;
export function realpathBestEffort(path: string): string;
export function isPathInside(candidate: unknown, root: unknown, cwd?: string): boolean;
export function repoRelativePath(candidate: unknown, root: unknown, cwd?: string): string | null;
export function isPathInsideRepo(candidate: unknown, root: unknown, cwd?: string): boolean;
export function normalizeOriginUrl(raw: string | null | undefined): string;
