// Types for the direct import of this hook's functions in
// `__tests__/hook-mcp-approved.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type Approval = 'unknown' | 'harbor' | 'approved' | 'unapproved';

export interface McpCall {
  server: string;
  tool?: string;
}

export const NO_CONFIG: string;

export function cursorServerIdentity(input: unknown, cwd: string): string | null;
export function keyIdentity(key: unknown): string | null;
export function serverIdentity(key: string, cwd: string): string | null;
export function isApproved(list: string[], identity: string): boolean;
export function unapprovedServer(
  matcher: { mcpApproved?: unknown } | null,
  call: McpCall | null,
  cwd: string,
  identityOf?: (key: string, cwd: string) => string | null,
): string | null;
export function approvalOf(list: unknown, identity: unknown): Approval;
