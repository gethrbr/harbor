// Types for the direct import of this hook's pure functions in
// `__tests__/action-command.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.
export type GuardedAction =
  | 'spend'
  | 'deploy'
  | 'db-change'
  | 'push-merge'
  | 'delete-data'
  | 'publish-release'
  | 'send-outside'
  | 'secrets';

export const ACTIONS: GuardedAction[];

export interface ActionHit {
  action: GuardedAction;
  /** A short phrase for the person ("git push", "terraform apply"). */
  why: string;
}

export interface CommandActionOptions {
  /** Stands in for the spend check (tests pass `() => null`). */
  spendReason?: (command: string, cwd: string) => string | null;
}

/** The guarded actions a shell command takes, in `ACTIONS` order. Never throws. */
export function commandActions(command: unknown, cwd: string, opts?: CommandActionOptions): ActionHit[];
/** The guarded actions an MCP tool call takes. Never throws. */
export function mcpActions(toolName: string, toolInput: unknown): ActionHit[];
/** The text a rule's names are matched against. */
export function callText(toolName: string, toolInput: unknown): string;
/** Whether every word of at least one name is in the text; true when there are no names. */
export function namesMatch(names: unknown, text: string): boolean;

/** A part of Harbor's setup a shell command would write, move or delete. */
export interface SetupWrite {
  path: string;
  /** From `setupPathKind`: `harbor`, `harbor-parent`, `agent-config`, ... */
  kind: string;
  /** Set when an interpreter in the command names the path: its code cannot be read first. */
  inCode?: boolean;
}

/** The parts of Harbor's setup a shell command would write, move or delete. Never throws. */
export function shellSetupWrites(command: unknown, cwd: string): SetupWrite[];

/**
 * The files a shell command prints for the agent to read, placed where the command runs.
 * Never throws: any error is no paths.
 */
export function shellReadPaths(command: unknown, cwd: string): string[];
/** The files a read-like tool call opens: Read's file, and Grep's path when it prints lines. */
export function toolReadPaths(toolName: string, toolInput: unknown, cwd: string): string[];
