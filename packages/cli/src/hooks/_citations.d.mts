// Types for the direct import of this hook's functions in
// `__tests__/hook-citations.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface WrongFlag {
  ordinal: number;
  reason: string;
}

export interface CitationBlock {
  kind: 'hook' | 'mcp';
  key?: string;
  ordinals: Set<number>;
}

export interface CitationCite {
  kind: 'cite';
  ordinals: number[];
  noise?: number[];
}

export type CitationEvent = CitationBlock | CitationCite;

export interface NormalizedEntry {
  role: unknown;
  blocks: unknown[];
}

export const SENTINEL_NAMES: string[];
export const MAX_APPLIED_ORDINALS: number;
export const LEARNING_REF: RegExp;
export const RECORD_TOOL_SUFFIX: string;
export const GET_KNOWLEDGE_TOOL_SUFFIX: string;
export const SERVED_LINE: RegExp;
export const KG_FENCE: string;
export const TEXT_BLOCK_TYPES: Set<string>;

export function citedOrdinalsIn(text: unknown): number[];
export function verdictsIn(text: unknown): { noise: number[]; wrong: WrongFlag[] };
export function renderedOrdinals(text: string): Set<number>;
export function hookAttachmentText(entry: unknown): string | null;
export function attributeCitations(
  events: CitationEvent[],
  numbersOf?: (cite: CitationCite) => number[],
): { hookOrdinals: Set<number>; byKey: Map<string, Set<number>> };
export function toolResultText(body: unknown): string;
export function normalizeEntry(entry: unknown): NormalizedEntry | null;
export function codexMcpRefText(entry: unknown): string | null;
