// Types for the direct import of this hook's functions in
// `__tests__/hook-host.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export type HostAgent = 'cursor' | 'copilot' | 'gemini' | 'opencode' | 'antigravity';

export interface AdoptedInput {
  agent: HostAgent | null;
  sessionId: string;
  cwd: string;
  event: string;
  toolName: string;
  transcriptPath: string;
  lastAssistantMessage: string;
  agentId: string;
  standDown?: true;
}

export const COPILOT_HOST_ENV: string;
export const DEVIN_HOOK_ENV: string;
export const GEMINI_EVENTS: Record<string, string>;
export const GEMINI_TOOL_NAMES: Record<string, string>;

export function hookAgent(): HostAgent | null;
export function hostIsGemini(): boolean;
export function hostIsOpenCode(): boolean;
export function hostIsCopilot(): boolean;
export function hostIsDevin(): boolean;
export function geminiDir(): string;
export function geminiWillCompress(input: unknown, cwd: unknown, dir?: string): boolean;
export function copilotDir(): string;
export function copilotTranscriptPath(sessionId: unknown): string;
export function hostAgentName(): HostAgent | 'codex' | 'claude' | null;
export function stringField(value: unknown): string;
export function isVsCodeTranscript(path: unknown): boolean;
/** Normalises a hook payload in place and returns what the hooks read off it. */
export function adoptHookInput(input: unknown): AdoptedInput;
export function adoptGeminiInput(input: unknown): void;
export function asGeminiOutput(out: unknown): unknown;
export const ANTIGRAVITY_EVENTS: Record<string, string>;
export const ANTIGRAVITY_TOOL_NAMES: Record<string, string>;
export function hostIsAntigravity(): boolean;
export function antigravityToolName(raw: unknown, args?: unknown): string;
export function antigravityMcpConfigFiles(): Array<[string, string]>;
export function antigravityToolInputAsClaude(tool: string, raw: unknown, cwd: string, rawName?: string, unclear?: string[]): unknown;
export function antigravityToolOf(rawName: unknown, rawArgs: unknown, cwd: string): { tool: string; input: unknown; unclear: string };
export function antigravityPrompt(text: unknown): string;
export function adoptAntigravityInput(input: unknown): void;
export function asAntigravityOutput(out: unknown, event: string, notes?: readonly string[]): Record<string, unknown>;
export function takeAntigravityNotes(sessionId: string): string[];
export function shellReadPath(command: unknown, cwd: string): string;
export function copilotToolInputAsClaude(toolName: string, raw: unknown, cwd: string): unknown;
export function newFilePaths(toolInput: unknown): string[];
export function toolFilePaths(toolInput: unknown): string[];
export function canonicalEvent(raw: unknown): string;
export function canonicalTool(raw: unknown): string;
export function savedMcpUrl(): string | null;
export function signedInToLocalApp(): boolean;
export function isOnePerson(): boolean;
export function said(text: string): string;
export function resetOnePersonForTests(): void;
