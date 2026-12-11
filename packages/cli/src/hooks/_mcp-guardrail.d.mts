// Types for the direct import of this hook's functions in
// `__tests__/hook-mcp-guardrail.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

import type { Candidate, Stopper } from './_guardrail.mjs';

export interface McpCall {
  server: string | null;
  tool: string;
  input: Record<string, unknown>;
}

export interface McpObservation {
  fired: number;
  blocking: (Stopper & { via: string; subject: string; approvalServer?: string }) | null;
}

export interface McpObserveOptions {
  record?: boolean;
  allowOnce?: boolean;
  cwd?: string;
}

export const MCP_CANDIDATES: Candidate[];

export function mcpCallOf(toolName: unknown, toolInput: unknown): McpCall | null;
export function writesSql(sql: unknown): boolean;
export function mcpMatches(matcher: Candidate | null, call: McpCall | null): boolean;
export function effectiveMcpCandidates(candidates?: Candidate[], rules?: unknown): Candidate[];
export function observeMcpCall(toolName: string, toolInput: unknown, sessionId: unknown, originUrl: unknown, options?: McpObserveOptions): McpObservation;
export function observeCursorMcpExecution(input: unknown, sessionId: unknown, originUrl: unknown, options?: McpObserveOptions): McpObservation;
