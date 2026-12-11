// Types for the direct import of this hook's functions in
// `__tests__/hook-action-rules.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type RuleMode = 'ask' | 'never' | 'step';

export interface ActionRule {
  id: string;
  text: string;
  mode: RuleMode;
  names: string[];
}

export interface HttpAnswer {
  status: number;
  body: unknown;
}

export interface ActionRulesOptions {
  apiBase: string;
  authHeader: string;
  originUrl?: string;
  now?: number;
  getImpl?: (url: string, authHeader: string, timeoutMs: number) => Promise<HttpAnswer | null>;
}

export interface FitOptions {
  command: unknown;
  cwd?: string;
  apiBase: string;
  authHeader: string;
  originUrl?: string;
  actions?: string[];
  postImpl?: (url: string, authHeader: string, body: unknown, timeoutMs: number) => Promise<HttpAnswer | null>;
}

export interface ActionHitWithRules {
  action: string;
  why: string;
  rules: ActionRule[];
}

export const ACTION_RULES_PATH: string;
export const ACTION_ASKED_PATH: string;
export const ACTION_RULES_FRESH_MS: number;
export const ACTION_RULES_TIMEOUT_MS: number;
export const ACTION_FIT_TIMEOUT_MS: number;

export function actionRulesFor(action: string, options: ActionRulesOptions): Promise<ActionRule[] | null>;
export function alreadyAsked(sessionId: string, ruleId: string): boolean;
export function noteAsked(sessionId: string, ruleIds: string | string[], now?: number): void;
export function rulesNotShown(rules: ActionRule[], sessionId: string): ActionRule[];
export function fitCommandText(actions: string | string[], command: unknown): string;
export function fitRules(action: string, rules: ActionRule[], options: FitOptions): Promise<ActionRule[] | null>;
export function actionNotice(hits: ActionHitWithRules[], options: { asksPerson: boolean }): string;
