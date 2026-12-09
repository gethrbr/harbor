// The hook's own matchers, typed for the CLI.
//
// `harbor check`, `harbor guardrail test`, `harbor allow-once` and `harbor dispute`
// answer questions about what the hook decides, so they ask the hook's modules rather
// than a copy of them. A second matcher here would be a second answer to "does this rule
// stop that command", and the two would drift the first time one of them changed.

// @ts-expect-error - plain `.mjs` hook modules with no types, typed by the interfaces below.
// `../hooks/`: the package-root build output, from both `src/` and `dist/`, as
// `guardrail-drain.ts` imports `_fire-drain.mjs`. One line, so the directive stays on it.
// prettier-ignore
import * as untypedGuardrail from '../hooks/_guardrail.mjs';
// @ts-expect-error - see above.
// prettier-ignore
import * as untypedResolve from '../hooks/_resolve-command.mjs';
// @ts-expect-error - see above.
// prettier-ignore
import * as untypedFile from '../hooks/_file-guardrail.mjs';
// @ts-expect-error - see above.
// prettier-ignore
import * as untypedMcp from '../hooks/_mcp-guardrail.mjs';
// @ts-expect-error - see above.
// prettier-ignore
import * as untypedAllowOnce from '../hooks/_allow-once.mjs';
// @ts-expect-error - see above.
// prettier-ignore
import * as untypedApproved from '../hooks/_mcp-approved.mjs';

export type MachineMode = 'observe' | 'hold' | 'block';

/** A rule as the hook carries it after the merge: a matcher plus its mode and words. */
export interface MachineRule {
  readonly id: string;
  readonly mode: MachineMode;
  readonly why?: string;
  readonly guardrailId?: string;
  readonly [key: string]: unknown;
}

export interface ResolvedCall {
  readonly program: string;
  readonly argv: readonly string[];
  /** How the call was reached: `direct`, or a launcher such as `pnpm exec` or `yarn bin`. */
  readonly via?: string;
}

interface GuardrailModule {
  readonly CANDIDATES: readonly MachineRule[];
  allRules(originUrl: string): unknown[];
  effectiveCandidates(candidates: readonly MachineRule[], rules: unknown[]): MachineRule[];
  candidatesFor(call: ResolvedCall, candidates: readonly MachineRule[], command: string): MachineRule[];
  modeOf(candidate: MachineRule): MachineMode;
  reasonFor(candidate: MachineRule, options?: { code?: string; asks?: boolean; cwd?: string }): string;
}

interface ResolveModule {
  resolve(command: string, cwd: string): ResolvedCall[];
}

interface FileModule {
  readonly FILE_CANDIDATES: readonly MachineRule[];
  effectiveFileCandidates(candidates: readonly MachineRule[], rules: unknown[]): MachineRule[];
  /** `cwd` places a glob that names no place of its own (`secrets/**`) at the repo's root. */
  fileCandidatesFor(call: { tool: string; path: string; cwd?: string }, candidates: readonly MachineRule[]): MachineRule[];
  normaliseTool(tool: string): string | null;
  absolutePath(filePath: string, cwd: string): string;
}

interface McpModule {
  readonly MCP_CANDIDATES: readonly MachineRule[];
  effectiveMcpCandidates(candidates: readonly MachineRule[], rules: unknown[]): MachineRule[];
  mcpCallOf(toolName: string, toolInput: unknown): unknown;
  mcpMatches(matcher: MachineRule, call: unknown): boolean;
}

/** One refusal as the hook remembered it (`noteRefusal` in `_allow-once.mjs`). */
export interface Refusal {
  readonly code: string;
  readonly ruleId: string;
  readonly guardrailId: string | null;
  readonly mode: MachineMode;
  readonly targetClass: string | null;
  /**
   * `devin`: Devin runs the Claude hooks (`sessionVendor`).
   * `copilot`: Copilot CLI runs Harbor's own hook file, which marks it.
   */
  readonly vendor: 'claude' | 'codex' | 'cursor' | 'devin' | 'copilot';
  readonly via: 'command' | 'file' | 'mcp';
  /** What was refused: the command, the path, or the MCP tool. Local only. */
  readonly subject: string;
  readonly originUrl: string;
  readonly at: string;
}

export interface Grant {
  readonly code: string;
  readonly ruleId: string;
  readonly reason: string;
  readonly at: string;
  readonly expiresAt: string;
}

interface AllowOnceModule {
  readonly ALLOW_ONCE_TTL_MS: number;
  readonly REFUSALS_PATH: string;
  readonly ALLOW_ONCE_PATH: string;
  refusalCode(ruleId: string, fingerprint: string): string;
  normalizeCode(raw: string): string;
  noteRefusal(entry: Refusal, now?: number): void;
  findRefusal(code: string, now?: number): Refusal | null;
  grantAllowOnce(refusal: Refusal, reason: string, now?: number): Grant;
}

export const guardrail = untypedGuardrail as GuardrailModule;
export const resolveCommand = (untypedResolve as ResolveModule).resolve;
export const fileFamily = untypedFile as FileModule;
export const mcpFamily = untypedMcp as McpModule;
export const allowOnce = untypedAllowOnce as AllowOnceModule;

/** What Harbor Guard rule B's list says about one server (`approvalOf` in `_mcp-approved.mjs`). */
export type Approval = 'approved' | 'unapproved' | 'harbor' | 'unknown';

interface ApprovedModule {
  approvalOf(list: readonly string[], identity: string | null): Approval;
}

export const approvalOf = (list: readonly string[], identity: string | null): Approval =>
  (untypedApproved as ApprovedModule).approvalOf(list, identity);

/** The approved-servers list in force in a repo, and the mode a call to any other server gets. */
export interface ApprovedList {
  readonly servers: readonly string[];
  readonly mode: MachineMode;
}

/** The repo's approved-servers list (rule B), or `null` when none is synced or set here. */
export function approvedListIn(active: ActiveRules): ApprovedList | null {
  const rule = active.mcp.find((candidate) => Array.isArray(candidate.mcpApproved));
  if (rule === undefined) return null;
  const servers = (rule.mcpApproved as unknown[]).filter((entry): entry is string => typeof entry === 'string');
  return { servers, mode: rule.mode };
}

/** The three families' rules in force in the repo at `originUrl`, read once. */
export interface ActiveRules {
  readonly command: readonly MachineRule[];
  readonly file: readonly MachineRule[];
  readonly mcp: readonly MachineRule[];
}

/**
 * What the hook would hold against a call in this repo right now: the synced rules for
 * the workspace and this repo's Space, with this machine's own file on top. A built-in no
 * rule turned on matches nothing, here as in the hook.
 */
export function activeRules(originUrl: string): ActiveRules {
  const rules = guardrail.allRules(originUrl);
  return {
    command: guardrail.effectiveCandidates(guardrail.CANDIDATES, rules),
    file: fileFamily.effectiveFileCandidates(fileFamily.FILE_CANDIDATES, rules),
    mcp: mcpFamily.effectiveMcpCandidates(mcpFamily.MCP_CANDIDATES, rules),
  };
}

/** Every rule this repo carries, by id, across the three families. */
export function rulesById(active: ActiveRules): Map<string, MachineRule> {
  const byId = new Map<string, MachineRule>();
  for (const rule of [...active.command, ...active.file, ...active.mcp]) byId.set(rule.id, rule);
  return byId;
}
