// Types for the direct import of this hook's functions in
// `__tests__/hook-guardrail.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type GuardMode = 'observe' | 'hold' | 'block';

export interface Remedy {
  run: string;
  cwd?: string;
  does?: string;
  requires?: string;
}

/** A command matcher, a rule, or both: every field is optional past `id`. */
export interface Candidate {
  id: string;
  program?: string;
  argv?: string[];
  flags?: string[];
  anyFlags?: string[];
  notFlags?: string[];
  afterToken?: string;
  minPositional?: number;
  targetClass?: string | string[];
  mode?: string;
  seen?: number;
  why?: string;
  remedy?: Remedy;
  targets?: string[];
  pathGlob?: string[];
  mcpTool?: string;
  mcpApproved?: string[];
  spaceId?: string;
  [field: string]: unknown;
}

export interface ResolvedCall {
  program: string;
  argv: string[];
  rawProgram?: string;
  via?: string;
}

export interface RuleLayers {
  synced: Candidate[];
  local: Candidate[];
}

export interface Stopper extends Candidate {
  code: string;
}

export interface Grant {
  code: string;
  reason: string;
}

export interface Settled {
  stop: Stopper | null;
  lifted: Map<string, Grant> | null;
}

export const GUARDRAIL_FIRES_PATH: string;
export const GUARDRAIL_RULES_PATH: string;
export const GUARDRAIL_SYNCED_PATH: string;
export const CANDIDATES: Candidate[];
export const EXCEPTION_REASON_MAX: number;

export function operandsOf(matcher: Candidate | null, call: ResolvedCall | null): string[];
export function aboutTargets(matcher: Candidate | null): boolean;
export function matches(matcher: Candidate | null, call: ResolvedCall | null, command?: string): boolean;
export function loadRules(path?: string): Candidate[];
export function spaceRulesFor(originUrl: string): Candidate[];
export function allRules(originUrl?: string, layers?: RuleLayers): Candidate[];
export function ruleLayers(originUrl?: string): RuleLayers;
export function localOverrides(layers: RuleLayers): Map<string, GuardMode>;
export function effectiveCandidates(candidates?: Candidate[], rules?: unknown): Candidate[];
export function allowedMode(candidate: unknown, requested: unknown): GuardMode;
export function candidatesFor(call: ResolvedCall, candidates?: Candidate[], command?: string): Candidate[];
export function machineKey(): string;
export function recordFire(row: Record<string, unknown>): void;
export function settle(stoppers: Stopper[], allowOnce: boolean): Settled;
export function exceptionFields(lifted: Map<string, Grant> | null, code: string | null): { exceptionReason?: string };
export function observeCommand(
  command: string,
  cwd: string,
  sessionId: unknown,
  originUrl: unknown,
  options?: { record?: boolean; allowOnce?: boolean },
): { fired: number; blocking: (Stopper & { targets: string[]; via: string; subject: string }) | null };
export function modeOf(candidate: unknown): GuardMode;
export function hasRemedy(candidate: unknown): boolean;
export function remedyOf(candidate: Candidate | null, options?: { cwd?: string }): { run: string; cwd: string | null; does: string } | null;
export function reasonFor(candidate: Candidate | null, options?: { code?: string; cwd?: string; asks?: boolean }): string;
