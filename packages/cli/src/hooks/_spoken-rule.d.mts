// Types for the direct import of this hook's functions in
// `__tests__/hook-spoken-rule.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type RuleTier = 'tight' | 'loose';

export interface RuleMatch {
  tier: RuleTier;
  why: string;
}

export interface PendingRule {
  quote: string;
  tier?: RuleTier;
  at?: string;
  proposed?: string;
}

export interface RuleNote {
  sessionId: string;
  createdAt: string;
  pendingRule?: PendingRule;
  askedRule?: { quote: string; at: string };
  unrecordedRule?: { quote: string };
  lastTyped?: { hashes: string[]; at: string };
  [field: string]: unknown;
}

export interface PickedAnswer {
  question: string;
  answer: string;
}

export const RULE_LINE_MAX_CHARS: number;
export const OLD_CURSOR_NOTICE: string;
export function promptLines(prompt: unknown): string[];
export function normalizeRuleLine(line: unknown): string;
export function ruleFeatures(line: string, dims: number): number[];
export function isProseLine(line: string): boolean;
export function classifierReads(line: string): boolean;
export function ruleScore(line: string): number;
export function classifierBar(line: string, model?: { threshold: number; hebrewThreshold?: number }): number;
export function ruleStatedLines(prompt: unknown): Array<{ line: string } & RuleMatch>;
export function classifyLine(line: string, options?: { classifier?: boolean }): RuleMatch | null;
export function renderRuleNote(matches: unknown, options?: { confirmed?: boolean; carried?: boolean }): string | null;
export function askedRuleIn(agentText: unknown): string | null;
export function isShortYes(prompt: unknown): boolean;
export function planRuleNote(sessionId: string, prompt: string): { text: string | null; hashes: string[] };
export function statedLineWords(text: unknown): string;
export function statedLineHash(text: unknown): string | null;
export function statedLineHashes(lines: readonly string[] | null | undefined): string[];
export function pickedSave(answers: readonly PickedAnswer[] | null | undefined): boolean;
export function quotedFrom(quote: unknown, typed: readonly string[] | null | undefined): boolean;
export function pickedQuoteHashes(statedBy: unknown, turn: { typed: string[]; answers: PickedAnswer[] } | null | undefined): string[];
export function renderRuleFollowUp(rule: PendingRule, options?: { oldCursor?: boolean }): string;
export function cursorDropsNotes(cursorVersion: unknown): boolean;
export function oldCursorNoticeDue(cursorVersion: unknown): boolean;
export function ruleHint(rule: PendingRule): string;
export function ruleNotePathFor(sessionId: string): string;
export function readRuleNote(sessionId: unknown): RuleNote | null;
export function writeRuleNote(sessionId: unknown, patch: Record<string, unknown> | null): void;
