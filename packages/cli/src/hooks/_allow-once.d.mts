// Types for the direct import of this hook's functions in
// `__tests__/hook-allow-once.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface Refusal {
  code: string;
  ruleId: string;
  at?: string;
  [field: string]: unknown;
}

export interface Grant {
  code: string;
  ruleId: string;
  reason: string;
  at: string;
  expiresAt: string;
}

export interface ResolvedCall {
  program: string;
  rawProgram?: string;
  argv: readonly string[];
}

export const REFUSALS_PATH: string;
export const ALLOW_ONCE_PATH: string;
export const ALLOW_ONCE_TTL_MS: number;
export const REFUSAL_TTL_MS: number;
export const CODE_LENGTH: number;
export const CLI_VERB_ALIASES: Readonly<Record<string, string>>;
export const CLI_VALUE_FLAGS: Set<string>;

export function refusalCode(ruleId: string, fingerprint: string): string;
export function normalizeCode(raw: unknown): string;
export function noteRefusal(entry: Refusal, now?: number): void;
export function findRefusal(code: unknown, now?: number): Refusal | null;
export function grantAllowOnce(refusal: Refusal, reason: string, now?: number): Grant;
export function liveGrants(now?: number): Map<string, Grant>;
export function takeGrants(codes: readonly string[], now?: number): boolean;
export function cliCall(argv: unknown): { verb: string | null; flags: Set<string> };
export function personOnlyVerb(calls: unknown): string | null;
