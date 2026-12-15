// Types for the direct import of this hook's functions in
// `__tests__/hook-credentials.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type CredentialAgent = 'claude' | 'codex' | 'cursor' | 'copilot' | 'gemini' | 'opencode' | 'antigravity';

export interface ActiveCredential {
  agent: CredentialAgent | null;
  header: string | null;
}

export interface UsableAuth {
  runnerToken: string;
  workspaceId: string;
  apiUrl: string;
  [key: string]: unknown;
}

export type PauseMode = 'off' | 'capture' | 'on';

export interface SyncedConfig {
  apiBase: string;
  origins: Set<string>;
  pause: { global: PauseMode | null; repos: Record<string, PauseMode> };
  toolGuard: boolean;
  receipt: boolean;
  outsideReposSpace: string | null;
}

export function isKeySafeApiBase(apiBase: unknown, env?: Record<string, string | undefined>): boolean;
export function isHarborMcpUrl(mcpUrl: unknown, env?: Record<string, string | undefined>): boolean;
export function hostOf(raw: unknown): string | null;
export function readAuthHeader(): string | null;
export function readActiveCredential(): ActiveCredential;
export function readUsableAuth(): UsableAuth | null;
export function asBearer(raw: unknown): string | null;
export function copilotMcpConfigPath(): string;
export function geminiSettingsPath(): string;
export function antigravityMcpConfigPath(): string;
export function openCodeConfigFiles(): string[];
export function readOpenCodeBearer(): { path: string; header: string } | null;
export function stripJsonComments(raw: string): string;
export function jsoncAsJson(raw: string): string;
/** The document with the Harbor `Authorization` replaced, or null when it has none. */
export function setCodexAuthorization(content: string, headerValue: string): string | null;
export function resolveMintProvider(
  hasClaude?: boolean,
  hasCodex?: boolean,
  hasCursor?: boolean,
  hasCopilot?: boolean,
  hasGemini?: boolean,
  hasOpenCode?: boolean,
  hasAntigravity?: boolean,
): string;
export function readSyncedConfig(): SyncedConfig | null;
export function refreshSyncedOrigins(): Promise<Set<string> | null>;
export function repoArms(config: unknown, originUrl: string): { recall: boolean; capture: boolean };
