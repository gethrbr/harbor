import {
  type UseMutationResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { KM_ONE } from "@/lib/constants/km-names";
import { GUARDRAIL_PICKUP, SENTENCE_RULE } from "@/lib/edition-copy";

import { extractErrorMessage } from "./api-error";
import api from "./axios";
import { createConvention } from "./conventions";
import { toastApiError, toastError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

/**
 * There is no warn rung on the ladder, because `PreToolUse` has no dependable
 * non-blocking channel on any supported host.
 * Nothing can write the legacy `WARN` enum value, so nothing here renders it.
 */
/**
 * `HOLD`: the call runs only once a person says yes. Claude Code pauses on its own permission prompt; Codex,
 * Cursor and Copilot cannot pause on that event, so there it refuses with a
 * code a person lifts with `harbor allow-once`.
 */
export type GuardrailMode = "OBSERVE" | "HOLD" | "BLOCK";
export type GuardrailOrigin = "GENERATED" | "AUTHORED";

/**
 * The buckets, most destructive first. This ORDER is load-bearing: it is
 * how the fire bar is stacked, so the part of a rule's traffic that destroys
 * something unrecoverable reads left-to-right as the serious end.
 */
export const TARGET_CLASSES = [
  "source",
  "home",
  "unknown",
  "other",
  "build",
  "scratch",
] as const;
export type TargetClass = (typeof TARGET_CLASSES)[number];

/**
 * What each bucket is, in words that finish "only when it points at …", so a
 * rule narrowed to `source` says where rather than the bucket's name
 * (proof, 2026-12-07: "only on source" did not say what source is).
 */
export const TARGET_CLASS_WORDS: Record<TargetClass, string> = {
  source: "source folders (src/, app/, packages/)",
  home: "your agents' home folders (~/.claude, ~/.codex)",
  unknown: "paths it cannot work out",
  other: "other paths",
  build: "build output (dist/, node_modules/)",
  scratch: "scratch folders (/tmp/)",
};

/** "source folders (src/, app/, packages/) or scratch folders (/tmp/)". */
export function targetWords(classes: readonly TargetClass[]): string {
  return classes.map((c) => TARGET_CLASS_WORDS[c] ?? c).join(" or ");
}

/** A matcher over a resolved SHELL call. */
export interface CommandMatcher {
  id: string;
  program: string;
  argv?: string[];
  flags?: string[];
  anyFlags?: string[];
  notFlags?: string[];
  afterToken?: string;
  minPositional?: number;
  targetClass?: TargetClass[];
}

/**
 * A matcher over a FILE tool call.
 *
 * A glob, never a regex. These are evaluated inside `PreToolUse` on every
 * file write in everyone's session; a regex authored through this page is
 * a catastrophic-backtracking hazard pointed at the whole workspace at once.
 */
export interface FileMatcher {
  id: string;
  /** `Read` is Harbor Guard's secret-read rules (the library's `reading .env`). */
  tool?: "Write" | "Edit" | "Read";
  pathGlob: string[];
  notPathGlob?: string[];
  targetClass?: TargetClass[];
}

/**
 * A matcher over an MCP tool call.
 *
 * The tool is the key; the server is optional. A server is named by whoever
 * installed it, and Cursor never sends one, so the machines check `mcpServer` only
 * where the host names a server. `writesSql` matches only an `execute_sql`-style
 * call whose SQL is not a read; the SQL itself never leaves the machine.
 */
export interface McpMatcher {
  id: string;
  mcpTool: string;
  mcpServer?: string;
  writesSql?: true;
}

/**
 * **A union, not one widened shape, because the MACHINE routes a rule by
 * which predicate it carries.** A matcher holding both `program` and `pathGlob`
 * was claimed by both hook families - one row, two matchers, two chances to
 * refuse the same call - so the server refuses that shape and this type refuses
 * to describe it. The third family is by `mcpTool`.
 */
export type GuardrailMatcher =
  | CommandMatcher
  | FileMatcher
  | McpMatcher
  | McpApprovedMatcher;

/**
 * Harbor Guard rule B: the MCP servers the workspace approves, by what each is (a
 * host, or a program and package, as `harbor scan` prints it). A machine
 * matches a call to a server it can name and finds not on the list, so the
 * rule's mode decides what an unapproved server gets.
 */
export interface McpApprovedMatcher {
  id: string;
  mcpApproved: string[];
}

/** The id the page files a workspace's one approved-servers list under. */
export const MCP_APPROVED_ID = "mcp-approved-servers";

/** The fourth family's narrowing (rule B). */
export function isMcpApprovedMatcher(
  matcher: GuardrailMatcher,
): matcher is McpApprovedMatcher {
  return "mcpApproved" in matcher;
}

/** Narrowing, so a surface never prints `undefined` for the family it forgot. */
export function isFileMatcher(
  matcher: GuardrailMatcher,
): matcher is FileMatcher {
  return "pathGlob" in matcher;
}

/**
 * A rule that stops reads, not writes: what it catches destroys nothing, so its
 * fires are never "unrecoverable" (live test of 0.6.37 on prod: three blocked
 * `.env` reads showed "1 unrecoverable" in red, for one under `packages/`).
 */
export function readsOnly(matcher: GuardrailMatcher): boolean {
  return isFileMatcher(matcher) && matcher.tool === "Read";
}

/** The third family's narrowing. */
export function isMcpMatcher(matcher: GuardrailMatcher): matcher is McpMatcher {
  return "mcpTool" in matcher;
}

/** The command family, which is what is left once the other two are ruled out. */
export function isCommandMatcher(
  matcher: GuardrailMatcher,
): matcher is CommandMatcher {
  return "program" in matcher;
}

export interface GuardrailRemedy {
  run: string;
  cwd?: string;
  /** Optional: the machine prints the command without it. */
  does?: string;
}

// Authoring a matcher. The draft is all strings, because that is what an
// `<input>` holds, and one pure function builds the matcher from the draft
// alone. Spreading the stored matcher over the output would keep a cleared
// field (such as `afterToken`) alive.

export type MatcherKind = "command" | "file" | "mcp";

export interface MatcherDraft {
  kind: MatcherKind;
  /** Command arm. */
  program: string;
  argv: string;
  flags: string;
  anyFlags: string;
  notFlags: string;
  afterToken: string;
  /** Kept as text: "" is unset, and `0` is a meaningful value that is not unset. */
  minPositional: string;
  /** File arm. `""` means either tool. */
  tool: "" | "Write" | "Edit" | "Read";
  pathGlob: string;
  notPathGlob: string;
  /** Both arms. */
  buckets: TargetClass[];
  /** MCP arm. `mcpServer` "" means any server. */
  mcpTool: string;
  mcpServer: string;
  writesSql: boolean;
}

export const EMPTY_MATCHER_DRAFT: MatcherDraft = {
  kind: "command",
  program: "",
  argv: "",
  flags: "",
  anyFlags: "",
  notFlags: "",
  afterToken: "",
  minPositional: "",
  tool: "",
  pathGlob: "",
  notPathGlob: "",
  buckets: [],
  mcpTool: "",
  mcpServer: "",
  writesSql: false,
};

/** Whitespace or commas, so a pasted list works however it was punctuated. */
export function splitTokens(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Load an existing matcher into the form. */
export function draftFromMatcher(
  matcher: GuardrailMatcher | undefined,
): MatcherDraft {
  // The approved-servers list has its own section and no draft form.
  if (matcher === undefined || isMcpApprovedMatcher(matcher)) {
    return { ...EMPTY_MATCHER_DRAFT };
  }

  if (isMcpMatcher(matcher)) {
    return {
      ...EMPTY_MATCHER_DRAFT,
      kind: "mcp",
      mcpTool: matcher.mcpTool,
      mcpServer: matcher.mcpServer ?? "",
      writesSql: matcher.writesSql === true,
    };
  }

  if (isFileMatcher(matcher)) {
    return {
      ...EMPTY_MATCHER_DRAFT,
      kind: "file",
      tool: matcher.tool ?? "",
      pathGlob: matcher.pathGlob.join(" "),
      notPathGlob: matcher.notPathGlob?.join(" ") ?? "",
      buckets: [...(matcher.targetClass ?? [])],
    };
  }

  return {
    ...EMPTY_MATCHER_DRAFT,
    kind: "command",
    program: matcher.program,
    argv: matcher.argv?.join(" ") ?? "",
    flags: matcher.flags?.join(" ") ?? "",
    anyFlags: matcher.anyFlags?.join(" ") ?? "",
    notFlags: matcher.notFlags?.join(" ") ?? "",
    afterToken: matcher.afterToken ?? "",
    minPositional:
      matcher.minPositional === undefined ? "" : String(matcher.minPositional),
    buckets: [...(matcher.targetClass ?? [])],
  };
}

/** `a/b-*.ts` → `a-b-ts`, so a generated id is readable and URL-safe. */
function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120) || "rule"
  );
}

/** The server's bound on `matcher.id`, and on `GuardrailFire.candidateKey`. */
const MAX_MATCHER_ID = 120;

/**
 * 32-bit FNV-1a, base36, exactly 7 characters.
 *
 * Not a security hash and nothing verifies it. Its whole job is to keep
 * two rules off one id; it hides nothing and is never checked on the way back.
 */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    // The FNV prime by shift-add: `hash * 16777619` leaves the range a double
    // holds exactly, so the multiply would round and the hash would not be
    // stable across engines.
    hash =
      (hash +
        ((hash << 1) +
          (hash << 4) +
          (hash << 7) +
          (hash << 8) +
          (hash << 24))) >>>
      0;
  }
  return hash.toString(36).padStart(7, "0");
}

/**
 * The id a new rule is filed under.
 *
 * Two rules must not share an id: the hook merges rules by id, field by field
 * (`allRules`, `_guardrail.mjs`), so one predicate would overwrite the other.
 * The id therefore names the whole predicate, not just the command.
 *
 * The hash covers the base too, because `slug` is lossy (`.env` and `.env.*`
 * both read `env`). No suffix when there is nothing to disambiguate.
 */
function generatedId(base: string, distinguishing: readonly string[]): string {
  const readable = slug(base);
  const parts = distinguishing.filter((part) => part !== "");
  if (parts.length === 0 && readable === base.toLowerCase()) return readable;
  const suffix = shortHash([base, ...parts].join("\u0000"));
  const stem = readable
    .slice(0, MAX_MATCHER_ID - suffix.length - 1)
    .replace(/-+$/, "");
  return `${stem}-${suffix}`;
}

/**
 * The matcher this draft describes.
 *
 * Never carries a field from the other family. Both server arms are `.strict()`
 * and the machine routes a rule by which predicate it holds, so a row carrying
 * `program` and `pathGlob` would be claimed by both hook families.
 *
 * `id` is preserved when editing and never regenerated: fires are counted under
 * it, so renaming it would drop the rule's history. A generated `id` names the
 * whole predicate (see `generatedId`).
 */
export function buildMatcher(
  draft: MatcherDraft,
  existingId?: string,
): GuardrailMatcher {
  const buckets =
    draft.buckets.length > 0 ? { targetClass: [...draft.buckets] } : {};

  if (draft.kind === "mcp") {
    const tool = draft.mcpTool.trim();
    const server = draft.mcpServer.trim();
    return {
      id:
        existingId ??
        generatedId(`mcp-${tool || "any"}`, [
          server ? `server:${server}` : "",
          draft.writesSql ? "writes-sql" : "",
        ]),
      mcpTool: tool,
      ...(server ? { mcpServer: server } : {}),
      ...(draft.writesSql ? { writesSql: true as const } : {}),
    };
  }

  if (draft.kind === "file") {
    const globs = splitTokens(draft.pathGlob);
    const nots = splitTokens(draft.notPathGlob);
    return {
      id:
        existingId ??
        generatedId(`${draft.tool || "write"}-${globs[0] ?? "any"}`, [
          // The base already names the FIRST glob, and the hash covers the base.
          globs.length > 1 ? `glob:${globs.join(" ")}` : "",
          nots.length > 0 ? `not:${nots.join(" ")}` : "",
          draft.buckets.length > 0 ? `class:${draft.buckets.join(" ")}` : "",
        ]),
      ...(draft.tool ? { tool: draft.tool } : {}),
      pathGlob: globs,
      ...(nots.length > 0 ? { notPathGlob: nots } : {}),
      ...buckets,
    };
  }

  const program = draft.program.trim();
  const argv = splitTokens(draft.argv);
  const flags = splitTokens(draft.flags);
  const anyFlags = splitTokens(draft.anyFlags);
  const notFlags = splitTokens(draft.notFlags);
  const afterToken = draft.afterToken.trim();
  const positional = Number.parseInt(draft.minPositional, 10);

  return {
    id:
      existingId ??
      generatedId(`${program}-${argv.join("-") || "any"}`, [
        // Every predicate the base does not name. Two rules that differ in any
        // one of them are two rules, and the machine has to be able to tell.
        flags.length > 0 ? `flags:${flags.join(" ")}` : "",
        anyFlags.length > 0 ? `any:${anyFlags.join(" ")}` : "",
        notFlags.length > 0 ? `not:${notFlags.join(" ")}` : "",
        afterToken ? `after:${afterToken}` : "",
        Number.isInteger(positional) ? `min:${positional}` : "",
        draft.buckets.length > 0 ? `class:${draft.buckets.join(" ")}` : "",
      ]),
    program,
    ...(argv.length > 0 ? { argv } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(anyFlags.length > 0 ? { anyFlags } : {}),
    ...(notFlags.length > 0 ? { notFlags } : {}),
    ...(afterToken ? { afterToken } : {}),
    ...(Number.isInteger(positional) ? { minPositional: positional } : {}),
    ...buckets,
  };
}

/**
 * What stops this draft being saved, in the words the person needs, or null.
 *
 * Said here rather than let through to the 400. The server's zod message
 * for a missing `pathGlob` names the union arm that failed, which is accurate
 * and unreadable. The bounds are the server's, restated: they exist so a matcher
 * cannot be authored that no machine will accept.
 */
export function matcherDraftError(draft: MatcherDraft): string | null {
  if (draft.kind === "mcp") {
    const name = /^[A-Za-z0-9_.-]{1,64}$/;
    if (draft.mcpTool.trim() === "") {
      return "An MCP rule needs the tool's name, as its server declares it.";
    }
    if (!name.test(draft.mcpTool.trim())) {
      return "A tool name is letters, digits, _, . and - only, up to 64 characters.";
    }
    if (draft.mcpServer.trim() !== "" && !name.test(draft.mcpServer.trim())) {
      return "A server name is letters, digits, _, . and - only, up to 64 characters.";
    }
    return null;
  }

  if (draft.kind === "file") {
    const globs = splitTokens(draft.pathGlob);
    if (globs.length === 0) {
      // Not a formality. A file rule with no path predicate matches every
      // write anybody makes, which is not a mistake somebody notices slowly.
      return "A file rule needs at least one path pattern, or it matches every write in the workspace.";
    }
    if (globs.length > 20) return "At most 20 path patterns.";
    if (globs.some((g) => g.length > 200)) {
      return "A path pattern is limited to 200 characters.";
    }
    return null;
  }

  if (draft.program.trim() === "") return "A command rule needs a program.";

  /**
   * `matcher.argv` is matched against the command's operands, and the hook
   * splits those off at the first token that does not start with `-`
   * (`operands`, `_guardrail.mjs`). A flag typed here does not narrow the rule,
   * it makes it unmatchable, and nothing downstream would report it.
   */
  const flagInArgv = splitTokens(draft.argv).find(
    (token) => token.startsWith("-") && token !== "--",
  );
  if (flagInArgv !== undefined) {
    return `Subcommand matches what the command acts on, and ${flagInArgv} reads as a flag there, so this rule could never fire. Put it in Flags.`;
  }
  if (draft.minPositional.trim() !== "") {
    const n = Number(draft.minPositional);
    if (!Number.isInteger(n) || n < 0 || n > 20) {
      return "The path count has to be a whole number between 0 and 20.";
    }
  }
  if (draft.afterToken.trim().length > 40) {
    return "The token to count from is limited to 40 characters.";
  }
  return null;
}

/**
 * Why a SAVED matcher can never match anything, or null.
 *
 * The draft guard above only protects the next rule. The one that taught
 * us this is already in the workspace, already armed, already on machines, and
 * the row describes it as "never matched anything", which reads as *the command
 * has not happened yet* rather than *this cannot fire*. Those are opposite
 * instructions to whoever is looking at it.
 */
export function unmatchableMatcher(matcher: GuardrailMatcher): string | null {
  if (!isCommandMatcher(matcher)) return null;
  const flag = (matcher.argv ?? []).find(
    (token) => token.startsWith("-") && token !== "--",
  );
  return flag === undefined
    ? null
    : `Its subcommand is ${flag}, which the machines read as a flag rather than something the command acts on, so this rule cannot match anything. Move it to flags.`;
}

/**
 * Whether saving this draft changes what the rule CATCHES.
 *
 * Compared as drafts rather than field by field, so a predicate added to the
 * form later cannot be forgotten here. A hand-written field list would miss
 * every new field and quietly tell somebody their evidence was safe.
 */
export function matcherDiffers(
  draft: MatcherDraft,
  existing: GuardrailMatcher | undefined,
): boolean {
  if (existing === undefined) return false;
  const before = draftFromMatcher(existing);
  const after = draftFromMatcher(buildMatcher(draft, "same"));
  return JSON.stringify(before) !== JSON.stringify(after);
}

/** What one replay saw at proposal time. A floor, never a census. */
export interface GuardrailEvidence {
  fires: number;
  sessions: number;
  window: string;
  sampledAt: string;
}

/**
 * Whether a replay's evidence records a real fire, rather than merely existing.
 *
 * `{ fires: 0 }` is a replay that looked and found nothing, so it is not
 * evidence. This decides a caption, not a rung; nothing gates a promotion.
 */
export function hasRealFires(evidence: GuardrailEvidence | null): boolean {
  return evidence !== null && evidence.fires > 0;
}

/**
 * Whether anything has actually matched this rule: what a replay saw, or what
 * the machines have since watched.
 *
 * It only picks which note the row puts under the ladder. The threshold matches
 * the fire bar above so the caption and the bar agree.
 *
 * `stat` is the entry for this rule's `matcher.id` from `GET /stats`, the key
 * the server counts by. The row's `_count.fires` would read zero for a rule
 * authored after its fires arrived.
 */
export function hasProvenFires(
  evidence: GuardrailEvidence | null,
  stat: Pick<GuardrailStat, "fires" | "lastFiredAt"> | undefined,
  /** `matcherChangedAt`: null when what this rule catches has never changed. */
  matcherChangedAt: string | null,
): boolean {
  if (hasRealFires(evidence)) return true;
  if (stat === undefined || stat.fires < 1) return false;
  /**
   * The watermark. Editing a matcher drops the rule's evidence, but the ledger
   * is keyed by `matcher.id`, which survives an edit. Fires recorded under the
   * old pattern must be ignored here, as the server ignores them, or the row
   * would caption matches the current pattern never made.
   */
  if (matcherChangedAt === null) return true;
  return (
    stat.lastFiredAt !== null &&
    Date.parse(stat.lastFiredAt) > Date.parse(matcherChangedAt)
  );
}

export interface Guardrail {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  /**
   * The Space a Space guardrail applies in: only repos bound to it refuse.
   * Null for a guardrail that applies in every repo.
   */
  space?: { id: string; name: string } | null;
  title: string;
  matcher: GuardrailMatcher;
  mode: GuardrailMode;
  origin: GuardrailOrigin;
  evidence: GuardrailEvidence | null;
  remedy: GuardrailRemedy | null;
  /** When what it catches last changed. Null means never. */
  matcherChangedAt: string | null;
  conventionId: string | null;
  convention: { id: string; body: string; status: string } | null;
  promotedAt: string | null;
  /**
   * Where a guardrail created from a suggestion came from, beyond its rule
   * (`conventionId` carries that one). Null for one written by hand, and absent
   * from a server that predates suggestions.
   */
  suggestedFrom?: { sources: StoredSuggestionSource[] } | null;
  /**
   * False for a file rule stored before the wildcard cap went to 4 (security
   * #74): no machine receives it until its pattern is edited. Absent from a
   * server that predates the flag.
   */
  servedToMachines?: boolean;
  createdAt: string;
  updatedAt: string;
  _count: { fires: number };
}

/**
 * Where a suggestion came from: the workspace's own work, never what anybody ran.
 *
 * - `rule`: a live rule the drafter bound to this command.
 * - `deny`: a repo's committed Claude settings deny it.
 * - `script`: a repo's package script runs it.
 * - `catalog`: a ready-made guardrail for a tool these repos use (`tools`
 *   empty means it fits any git repo).
 */
export type SuggestionSource =
  | {
      kind: "rule";
      conventionId: string;
      body: string;
      spaceId: string | null;
      /**
       * the words a person stated the rule
       * in, and who, when they said it to their agent. Absent otherwise.
       */
      statedBy?: string | null;
      saidBy?: { name: string | null; email: string } | null;
    }
  | { kind: "deny"; originUrl: string; agent: "claude"; entry: string }
  | {
      kind: "script";
      originUrl: string;
      file: string;
      name: string;
      command: string;
    }
  | { kind: "catalog"; originUrls: string[]; tools: string[] };

/** What a guardrail keeps of its sources: no rule text, which lives on the rule. */
export type StoredSuggestionSource =
  | { kind: "rule"; conventionId: string }
  | Exclude<SuggestionSource, { kind: "rule" }>;

export type SuggestionSeverity = "irreversible" | "risky" | "low";

export interface GuardrailSuggestion {
  /** Stable identity: the built-in's id, `rule:<conventionId>` or `deny:<command>`. */
  key: string;
  /** How the command reads on the card. */
  command: string;
  /** What the guardrail's title will be: what a developer reads when it stops them. */
  title: string;
  severity: SuggestionSeverity;
  catalogId: string | null;
  matcher: GuardrailMatcher;
  remedy: GuardrailRemedy | null;
  /** The workspace's own work first, then the catalog fit. */
  sources: SuggestionSource[];
  /** Whether a rule, a deny list or a script asks for it, beyond the catalog fitting. */
  fromWorkspace: boolean;
}

export interface SuggestionList {
  suggestions: GuardrailSuggestion[];
  /** Live rules that might name a command and have not been read for one yet. */
  undrafted: number;
}

/** The library's shelves, by the tool a command belongs to. Mirrors `LIBRARY_SHELVES` on the server. */
export const LIBRARY_SHELVES = [
  "git",
  "github",
  "databases",
  "docker",
  "cloud",
  "files",
  "mcp",
] as const;
export type LibraryShelf = (typeof LIBRARY_SHELVES)[number];

/** One ready-made guardrail, whether or not any repo here uses its tool. */
export interface LibraryEntry {
  /** The built-in id: a guardrail added from it carries this as `matcher.id`. */
  id: string;
  command: string;
  why: string;
  severity: SuggestionSeverity;
  shelf: LibraryShelf;
  /** The repo tools it is about. Empty means any git repo. */
  tools: string[];
  remedy: GuardrailRemedy | null;
}

/**
 * What a person can author by hand.
 *
 * `evidence` and `mode` are deliberately absent. Evidence is what a replay
 * saw, so a field for it would be a field for inventing it. Every rule is born
 * in observe and earns its way up.
 */
export interface CreateGuardrailInput {
  title: string;
  matcher: GuardrailMatcher;
  remedy?: GuardrailRemedy;
  /**
   * PROJECT with a `spaceId` files it in that Space, so only repos bound to
   * the Space refuse. The server stores a Space only at PROJECT level.
   */
  scopeLevel?: "WORKSPACE" | "PROJECT";
  spaceId?: string | null;
  /** The rule this guardrail enforces, when it came from "Enforce this". */
  conventionId?: string | null;
}

/**
 * A new rule from a command as a person types it (`git add -A`): the server
 * reads it into a command matcher, as `harbor guardrails add "<command>"` does.
 */
export interface CreateCommandGuardrailInput {
  title: string;
  command: string;
  conventionId?: string | null;
}

/**
 * What "Enforce this" drafts from one rule (`POST …/guardrails/draft`).
 *
 * The matcher has no `id`: the form names it on save with `buildMatcher`,
 * exactly as it names a hand-written one, so the two never disagree.
 *
 * - `matcher`: the form opens with it filled in.
 * - `unbindable`: the rule names no command to stop; `reason` says why.
 * - `failed`: the model had a bad minute; the form opens with the title only.
 */
export interface GuardrailDraft {
  outcome: "matcher" | "unbindable" | "failed";
  conventionId: string;
  matcher: Omit<CommandMatcher, "id"> | null;
  title: string;
  reason: string | null;
  /**
   * The Spaces the rule is filed in, in its own order. Empty for a
   * workspace-wide rule, and absent from a server that predates it. The
   * guardrail is saved into one of them.
   */
  spaces?: { id: string; name: string }[];
}

/**
 * Whether a rule names a command in backticks, so "Enforce this" is worth
 * offering on it.
 *
 * Most rules name no command. A code span that starts with a lowercase word and
 * carries an argument is the cheap signal; the drafter still answers
 * `unbindable` for the ones it lets through (`export default`, a sentence with
 * `npm run dev:up` in it).
 */
export function namesACommand(body: string): boolean {
  return /`[a-z][\w.-]*\s+[^`\n]+`/.test(body);
}

/**
 * What an edit may touch.
 *
 * No `mode` and no `evidence`, as on create: the ladder has one door,
 * `useSetGuardrailMode`.
 *
 * A `matcher` change is allowed at any mode, including while the rule is
 * refusing. The edit drops the rule's evidence and stamps `matcherChangedAt`,
 * because the count described the old predicate. The dialog says so.
 */
export interface UpdateGuardrailInput {
  title?: string;
  matcher?: GuardrailMatcher;
  remedy?: GuardrailRemedy | null;
  conventionId?: string | null;
}

export interface GuardrailStat {
  candidateKey: string;
  fires: number;
  /**
   * The newest fire under this key, ISO, or null when there are none.
   *
   * It is here because a matcher edit resets what the count means. The
   * ledger is keyed by `matcher.id` and that string survives an edit, so a raw
   * total can include matches the current pattern never made. "Is there a fire
   * after the edit" is exactly "is this later than that", so `fires` alone would
   * caption a rule with somebody else's evidence.
   */
  lastFiredAt: string | null;
  byTargetClass: Partial<Record<TargetClass | "unclassified", number>>;
  /**
   * How many people's newest fire ran under a weaker mode their own rule
   * file set, so a BLOCK rule can say it is not blocking everywhere. A count,
   * never names. Optional because a backend from before it sends none.
   */
  switchedOffLocally?: number;
  /**
   * Calls a person let through with `harbor allow-once`, and the
   * latest reason they typed. Several on one rule says it is drawn too wide.
   * Optional because a backend from before it sends none.
   */
  exceptions?: number;
  lastException?: { reason: string; at: string } | null;
  /** `harbor dispute` filings, and the latest reason. */
  disputes?: number;
  lastDispute?: { reason: string; at: string } | null;
  /** The newest dry run over a laptop's history that anyone shared. */
  dryRun?: { matched: number; total: number; days: number; at: string } | null;
}

/**
 * One observation, as much of it as is allowed to leave the machine.
 *
 * No `argv` and there never will be, which is what makes this list the
 * only vocabulary the panel has for a rule with no paths: who, when, how it was
 * reached, and how many operands there were. `schema.prisma` carries the
 * argument - un-leaking a path that was already uploaded is not possible.
 */
/**
 * The first published `harborloop` whose hook can refuse anything.
 *
 * Compare it against the version a machine reports, never against the source
 * tree: the installed package is what refuses.
 */
export const ENFORCING_CLI_VERSION = "0.4.0";

/**
 * Whether a machine on this version can refuse anything.
 *
 * Tri-state: `null` means unknown. A machine that reported no version, or one
 * that does not parse, is never assumed current, so a rule that refuses nothing
 * is not trusted by mistake.
 *
 * A prerelease of the minimum (`0.4.0-rc.1`) is not enforcing, per semver: it
 * sorts below the release it precedes.
 */
export function cliEnforcesGuardrails(version: string | null): boolean | null {
  if (!version) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(
    version.trim(),
  );
  if (!match) return null;

  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number);
  const prerelease = match[4] !== undefined;
  const [minMajor, minMinor, minPatch] =
    ENFORCING_CLI_VERSION.split(".").map(Number);

  const rank = (a: number, b: number, c: number): number =>
    a * 1_000_000 + b * 1_000 + c;
  const here = rank(major, minor, patch);
  const floor = rank(minMajor, minMinor, minPatch);

  if (here > floor) return true;
  if (here < floor) return false;
  // Exactly the floor: a release enforces, a prerelease of it does not.
  return !prerelease;
}

export interface GuardrailFire {
  id: string;
  candidateKey: string;
  guardrailId: string | null;
  /**
   * The mode AT THE MOMENT IT FIRED, not the rule's mode now. It is the
   * difference between "somebody was watched" and "somebody was stopped", and
   * reading today's rung off the parent row would rewrite that every promotion.
   */
  mode: GuardrailMode;
  program: string;
  via: string;
  targetClass: TargetClass | null;
  operandCount: number;
  /**
   * Nullable: a fire is evidence whether or not the host named the session.
   * Count anonymous fires separately rather than collapsing them into one
   * imaginary session.
   */
  sessionId: string | null;
  /** The person whose machine drained it. Null for a fire ingested without one. */
  userId: string | null;
  firedAt: string;
}

/**
 * What a set of fires says about a rule, once the `targetClass` split has
 * nothing to say about it.
 *
 * `_guardrail.mjs` writes `targetClass: null` unless the matcher declared its
 * operands are things it acts on (`targetClass` or `minPositional`), so rules
 * like `npm publish` or `git commit --no-verify` have no bucket split. This
 * digest summarises them from fields already on the fire rows.
 */
export interface FireDigest {
  /**
   * True when `sampled` is the newest slice of a longer ledger, and the
   * caller must say so. Every count here except `total` is of the sample, so
   * calling one of them "the sessions this rule fired in" would overclaim.
   */
  readonly truncated: boolean;
  readonly sampled: number;
  /** From `GuardrailStat`, which counts the whole ledger. Never `fires.length`. */
  readonly total: number;
  /** Fires that STOPPED somebody, by the mode at the moment each one fired. */
  readonly refused: number;
  readonly observed: number;
  /** Distinct named sessions. A burst from one runaway loop is `1`. */
  readonly sessions: number;
  /** Fires whose host named no session. Counted apart, never folded into one. */
  readonly unattributed: number;
  readonly people: number;
  /** `direct`, or the script chain the command was reached through, commonest first. */
  readonly routes: ReadonlyArray<{
    readonly via: string;
    readonly count: number;
  }>;
  readonly firstFiredAt: string | null;
  readonly lastFiredAt: string | null;
}

export function summarizeFires(
  fires: readonly GuardrailFire[],
  total: number,
): FireDigest {
  const sessions = new Set<string>();
  const people = new Set<string>();
  const byRoute = new Map<string, number>();
  let refused = 0;
  let unattributed = 0;
  let firstFiredAt: string | null = null;
  let lastFiredAt: string | null = null;

  for (const fire of fires) {
    // A leak carries its rule's mode but stopped nothing: the
    // secret was already in the output.
    if ((fire.mode === "BLOCK" || fire.mode === "HOLD") && fire.via !== "leak")
      refused += 1;
    if (fire.sessionId) sessions.add(fire.sessionId);
    else unattributed += 1;
    if (fire.userId) people.add(fire.userId);
    byRoute.set(fire.via, (byRoute.get(fire.via) ?? 0) + 1);
    // Compared as strings on purpose: these are ISO-8601 UTC out of Prisma,
    // which orders lexicographically, and `new Date()` per row per render is a
    // parse the comparison does not need.
    if (firstFiredAt === null || fire.firedAt < firstFiredAt)
      firstFiredAt = fire.firedAt;
    if (lastFiredAt === null || fire.firedAt > lastFiredAt)
      lastFiredAt = fire.firedAt;
  }

  return {
    /**
     * Measured against the aggregate, not the requested limit. `total` comes
     * from `GET /stats`, which counts the whole ledger, so this is true exactly
     * when rows exist that this sample does not contain.
     */
    truncated: total > fires.length,
    sampled: fires.length,
    total,
    refused,
    observed: fires.length - refused,
    sessions: sessions.size,
    unattributed,
    people: people.size,
    routes: [...byRoute.entries()]
      .map(([via, count]) => ({ via, count }))
      .sort((a, b) => b.count - a.count || a.via.localeCompare(b.via)),
    firstFiredAt,
    lastFiredAt,
  };
}

function basePath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/guardrails`;
}

async function fetchSuggestions(workspaceId: string): Promise<SuggestionList> {
  const res = await api.get<{ success: boolean; data: SuggestionList }>(
    `${basePath(workspaceId)}/suggestions`,
  );
  return res.data.data;
}

async function fetchLibrary(workspaceId: string): Promise<LibraryEntry[]> {
  const res = await api.get<{
    success: boolean;
    data: { entries: LibraryEntry[] };
  }>(`${basePath(workspaceId)}/library`);
  return res.data.data.entries;
}

async function draftSuggestions(
  workspaceId: string,
): Promise<{ drafted: number; remaining: number }> {
  const res = await api.post<{
    success: boolean;
    data: { drafted: number; remaining: number };
  }>(`${basePath(workspaceId)}/suggestions/draft`);
  return res.data.data;
}

async function acceptSuggestions(
  workspaceId: string,
  keys: string[],
): Promise<{
  created: { id: string; key: string; title: string }[];
  missing: string[];
}> {
  const res = await api.post<{
    success: boolean;
    data: {
      created: { id: string; key: string; title: string }[];
      missing: string[];
    };
  }>(`${basePath(workspaceId)}/suggestions/accept`, { keys });
  return res.data.data;
}

async function dismissSuggestion(
  workspaceId: string,
  key: string,
  note: string | null,
): Promise<{ proposalId: string | null }> {
  const res = await api.post<{
    success: boolean;
    data: { proposalId: string | null };
  }>(`${basePath(workspaceId)}/suggestions/dismiss`, { key, note });
  return res.data.data;
}

async function fetchGuardrails(workspaceId: string): Promise<Guardrail[]> {
  const res = await api.get<{ success: boolean; data: Guardrail[] }>(
    basePath(workspaceId),
  );
  return res.data.data;
}

async function fetchStats(workspaceId: string): Promise<GuardrailStat[]> {
  const res = await api.get<{ success: boolean; data: GuardrailStat[] }>(
    `${basePath(workspaceId)}/stats`,
  );
  return res.data.data;
}

async function fetchFires(
  workspaceId: string,
  candidateKey?: string,
  limit?: number,
): Promise<GuardrailFire[]> {
  const res = await api.get<{ success: boolean; data: GuardrailFire[] }>(
    `${basePath(workspaceId)}/fires`,
    {
      params: {
        ...(candidateKey ? { candidateKey } : {}),
        ...(limit ? { limit } : {}),
      },
    },
  );
  return res.data.data;
}

async function createGuardrail(
  workspaceId: string,
  input: CreateGuardrailInput | CreateCommandGuardrailInput,
): Promise<Guardrail> {
  const res = await api.post<{ success: boolean; data: Guardrail }>(
    basePath(workspaceId),
    { ...input, origin: "AUTHORED" },
  );
  return res.data.data;
}

async function draftGuardrail(
  workspaceId: string,
  conventionId: string,
): Promise<GuardrailDraft> {
  const res = await api.post<{ success: boolean; data: GuardrailDraft }>(
    `${basePath(workspaceId)}/draft`,
    { conventionId },
  );
  return res.data.data;
}

async function setGuardrailMode(
  workspaceId: string,
  guardrailId: string,
  mode: GuardrailMode,
): Promise<Guardrail> {
  const res = await api.patch<{ success: boolean; data: Guardrail }>(
    `${basePath(workspaceId)}/${guardrailId}/mode`,
    { mode },
  );
  return res.data.data;
}

async function updateGuardrail(
  workspaceId: string,
  guardrailId: string,
  input: UpdateGuardrailInput,
): Promise<Guardrail> {
  const res = await api.patch<{ success: boolean; data: Guardrail }>(
    `${basePath(workspaceId)}/${guardrailId}`,
    input,
  );
  return res.data.data;
}

async function deleteGuardrail(
  workspaceId: string,
  guardrailId: string,
): Promise<void> {
  await api.delete(`${basePath(workspaceId)}/${guardrailId}`);
}

/**
 * Errors show the server's own words, not a generic message: every refusal on
 * this resource names what is wrong (a matcher the schema will not take, a
 * remedy with no command to run), and that is how a curator learns what to fix.
 */
/**
 * `quiet`: no "Watching" toast, for a caller that moves the new rule to Block
 * or Hold at once and lets that step's own toast say what happened.
 */
export function useCreateGuardrail({
  quiet = false,
}: { quiet?: boolean } = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (input: CreateGuardrailInput) =>
      createGuardrail(workspaceId, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] });
      if (quiet) return;
      toast.success(
        "Watching. It will count what it catches and refuse nothing.",
      );
    },
    onError: (error) => {
      // The 409 for a duplicate `matcher.id` names the key and the rule already
      // filed under it. A flat fallback here would leave the curator with a
      // refusal and no way to tell what collided, which is the same as no check.
      toastApiError(
        `Couldn't create the ${KM_ONE.blocked}`,
        error,
        "create guardrail",
      );
    },
  });
}

/** "Enforce this": draft the guardrail one rule describes. Writes nothing. */
export function useDraftGuardrail() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (conventionId: string) =>
      draftGuardrail(workspaceId, conventionId),
    onError: (error) => {
      toastApiError(
        `Couldn't draft a ${KM_ONE.blocked}`,
        error,
        "draft guardrail",
      );
    },
  });
}

/**
 * One guardrail the sentence drafter wrote (`POST …/guardrails/draft-intent`).
 * The matcher has no `id`: `buildMatcher` names it on save, as for every rule.
 */
export interface IntentDraftRule {
  kind: "command" | "file" | "mcp";
  matcher:
    | Omit<CommandMatcher, "id">
    | Omit<FileMatcher, "id">
    | Omit<McpMatcher, "id">;
  title: string;
  reason: string;
  /** Example calls it catches, written by the model, not read from anyone's work. */
  wouldStop: string[];
}

/**
 * Guard rules from a sentence.
 *
 * - `rules`: zero or more guardrails, plus where the line is and what no
 *   pattern catches. Zero is an answer, not an error.
 * - `failed`: the model had a bad minute; the box says so.
 */
export type IntentDraft =
  | {
      outcome: "rules";
      rules: IntentDraftRule[];
      wouldPass: string[];
      leftToTheRule: string | null;
      questions: string[];
      ruleText: string;
    }
  | { outcome: "failed" };

/** A second pass on a draft: its rule lines, and what to change. */
export interface IntentRefine {
  previous: string[];
  feedback: string;
}

/** One draft request: the sentence, and on a second pass what to change. */
export interface IntentDraftRequest {
  intent: string;
  refine?: IntentRefine;
}

async function draftFromIntent(
  workspaceId: string,
  request: IntentDraftRequest,
): Promise<IntentDraft> {
  const res = await api.post<{ success: boolean; data: IntentDraft }>(
    `${basePath(workspaceId)}/draft-intent`,
    request,
  );
  return res.data.data;
}

/** Draft the guardrails one sentence asks for. Writes nothing. */
/**
 * Whether "What should your agents never do?" can draft rules: it needs a key
 * for the draft model. A local install without one says `false` on
 * `/health`; a hosted server says nothing, and always has the key.
 */
export function useGuardrailDraftsAvailable(): boolean {
  const { data } = useQuery({
    queryKey: ["health", "guardrail-drafts"],
    queryFn: async () => {
      const res = await api.get<{ guardrailDrafts?: boolean }>("/health");
      return res.data.guardrailDrafts !== false;
    },
    staleTime: 5 * 60_000,
  });
  return data === true;
}

export function useDraftFromIntent() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (request: IntentDraftRequest) =>
      draftFromIntent(workspaceId, request),
    onError: (error) => {
      toastApiError("Couldn't draft rules", error, "draft guardrails");
    },
  });
}

/** What saving a sentence's rules did, rule by rule. */
export interface IntentSaveResult {
  saved: number;
  /** The rules the server refused, each with its own words. */
  failed: { title: string; message: string }[];
  /** Set when the sentence itself was saved as a knowledge rule. */
  conventionId: string | null;
}

/**
 * Save the ticked guardrails, and the sentence as a knowledge rule when asked.
 *
 * The knowledge rule first, so every guardrail cites it. It is what agents
 * read before they act and what the action check judges per call, so it covers
 * what no pattern catches. A failure there still saves the guardrails: they
 * stand on their own.
 *
 * One rule's refusal does not stop the others. A 409 on a rule already
 * on the page is the common one, and it is reported by name, not as a failure
 * of the whole press. Every rule starts OBSERVING, as every new rule does.
 */
export function useSaveIntentGuardrails() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: async (input: {
      rules: IntentDraftRule[];
      ruleText: string | null;
    }): Promise<IntentSaveResult> => {
      const failed: IntentSaveResult["failed"] = [];
      let conventionId: string | null = null;
      if (input.ruleText) {
        try {
          const convention = await createConvention(workspaceId, {
            body: input.ruleText,
            category: "TOOLING",
            status: "ACTIVE",
          });
          conventionId = convention.id;
        } catch (error) {
          failed.push({
            title: `The sentence as a ${SENTENCE_RULE}`,
            message: extractErrorMessage(error, "It was not saved."),
          });
        }
      }
      let saved = 0;
      for (const rule of input.rules) {
        try {
          await createGuardrail(workspaceId, {
            title: rule.title,
            // Named the way the form names a hand-written rule, so the two agree.
            matcher: buildMatcher(
              draftFromMatcher({ id: "", ...rule.matcher } as GuardrailMatcher),
            ),
            ...(conventionId ? { conventionId } : {}),
          });
          saved += 1;
        } catch (error) {
          failed.push({
            title: rule.title,
            message: extractErrorMessage(error, "It was not saved."),
          });
        }
      }
      return { saved, failed, conventionId };
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] });
      queryClient.invalidateQueries({ queryKey: ["conventions", workspaceId] });
    },
  });
}

export function useGuardrails() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["guardrails", workspaceId],
    queryFn: () => fetchGuardrails(workspaceId),
    enabled: !!workspaceId,
  });
}

export function useGuardrailStats() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["guardrail-stats", workspaceId],
    queryFn: () => fetchStats(workspaceId),
    enabled: !!workspaceId,
  });
}

/**
 * One rule's fires, newest first.
 *
 * Keyed by candidate, so it is a per-row query and belongs behind a mount gate:
 * calling it from every row would fetch for rules nobody opened.
 *
 * `limit` is a ceiling, not pagination (the route caps it at 1000). The total
 * is `GuardrailStat.fires`, never `data.length`; `summarizeFires` takes the
 * total as a separate argument for that reason.
 */
export function useGuardrailFires(
  candidateKey?: string,
  options?: { limit?: number },
) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const limit = options?.limit;

  return useQuery({
    queryKey: ["guardrail-fires", workspaceId, candidateKey ?? "all", limit],
    queryFn: () => fetchFires(workspaceId, candidateKey, limit),
    enabled: !!workspaceId,
  });
}

interface SetModeVariables {
  guardrailId: string;
  mode: GuardrailMode;
  /** Set by the toast's own Undo: its confirmation offers no second Undo. */
  undo?: boolean;
}

interface SetModeContext {
  previous: Guardrail[] | undefined;
  /** The rule's mode before this press, for the toast's Undo. */
  was: GuardrailMode | undefined;
}

/**
 * The one door that changes what a rule DOES - see the notes on each callback.
 */
export function useSetGuardrailMode(): UseMutationResult<
  Guardrail,
  unknown,
  SetModeVariables,
  SetModeContext
> {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const key = ["guardrails", workspaceId];

  // Annotated because the toast's Undo calls this same mutation.
  const mutation: UseMutationResult<
    Guardrail,
    unknown,
    SetModeVariables,
    SetModeContext
  > = useMutation({
    mutationFn: ({ guardrailId, mode }: SetModeVariables) =>
      setGuardrailMode(workspaceId, guardrailId, mode),

    /**
     * Optimistic: the pill moves on the press and the row re-reads itself from
     * the new mode at once, instead of the control going dead for a round trip.
     *
     * The row is patched with `mode` alone; every other field keeps the value
     * the server last gave, so no invented timestamps are shown.
     */
    onMutate: async ({ guardrailId, mode }) => {
      // Any in-flight list refetch would land after this write and undo it.
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Guardrail[]>(key);
      const was = previous?.find((row) => row.id === guardrailId)?.mode;
      queryClient.setQueryData<Guardrail[]>(key, (rows) =>
        rows?.map((row) => (row.id === guardrailId ? { ...row, mode } : row)),
      );
      return { previous, was };
    },

    /**
     * Promotion is the act that can refuse a command in everyone's
     * session, so the failure path matters more than the success one. The
     * server's own words are surfaced verbatim rather than replaced with a
     * generic message, because a refusal here names what is actually wrong and
     * a generic one sends a curator looking in the wrong place.
     */
    onError: (error: unknown, _variables, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
      toastApiError(
        `Couldn't change the ${KM_ONE.blocked}'s mode`,
        error,
        "change guardrail mode",
      );
    },

    /**
     * The pill already moved optimistically, so the toast confirms what only the
     * server can: the change is now the workspace's answer, and no machine has
     * it yet. It carries Undo, because one press can take a Block rule off for
     * every person.
     *
     * One toast per rule (`id`), so pressing through the rungs replaces it. The
     * Undo's own confirmation takes another id: sonner closes the toast whose
     * action was pressed, and a new toast under that id would close with it.
     */
    onSuccess: (guardrail, { guardrailId, undo }, context) => {
      const was = undo ? undefined : context?.was;
      toast.success(
        guardrail.mode === "OBSERVE"
          ? `Back to observing. Your agents stop being refused ${GUARDRAIL_PICKUP}.`
          : guardrail.mode === "HOLD"
            ? `Now holding. A person confirms each call, starting ${GUARDRAIL_PICKUP}.`
            : `Now blocking. Your agents are refused ${GUARDRAIL_PICKUP}.`,
        {
          id: `guardrail-mode-${guardrailId}${undo ? "-undo" : ""}`,
          duration: 8000,
          action:
            was && was !== guardrail.mode
              ? {
                  label: "Undo",
                  onClick: () =>
                    mutation.mutate({ guardrailId, mode: was, undo: true }),
                }
              : undefined,
        },
      );
    },

    // `onSettled`, not `onSuccess`: a rolled-back failure has to re-read the
    // truth too, or the list keeps whatever the rollback restored forever.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: key });
    },
  });
  return mutation;
}

/**
 * Invalidates the stats as well as the list, because editing `matcher.id`
 * re-keys the ledger: fires are counted under that string, so stale stats would
 * show the old rule's numbers under the new rule's name.
 */
export function useUpdateGuardrail() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: ({
      guardrailId,
      input,
    }: {
      guardrailId: string;
      input: UpdateGuardrailInput;
    }) => updateGuardrail(workspaceId, guardrailId, input),
    onSuccess: (guardrail) => {
      queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] });
      queryClient.invalidateQueries({
        queryKey: ["guardrail-stats", workspaceId],
      });
      toast.success(
        guardrail.evidence === null && guardrail.mode === "OBSERVE"
          ? "Saved. You changed what it catches, so it only watches again until it has seen the new command in use."
          : "Saved.",
      );
    },
    onError: (error: unknown) => {
      toastApiError(
        `Couldn't save the ${KM_ONE.blocked}`,
        error,
        "update guardrail",
      );
    },
  });
}

/**
 * Deleting an enforcing rule is allowed, and the toast says what that means.
 * It fails the safe way (machines refuse less after the next sync), but it
 * still changes what happens in every agent session, and not at once.
 */
export function useDeleteGuardrail() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (guardrailId: string) =>
      deleteGuardrail(workspaceId, guardrailId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] });
      toast.success(
        `Deleted. Your agents stop being refused ${GUARDRAIL_PICKUP}, and what it already caught stays on record.`,
      );
    },
    onError: (error: unknown) => {
      toastApiError(
        `Couldn't delete the ${KM_ONE.blocked}`,
        error,
        "delete guardrail",
      );
    },
  });
}

/** Suggested guardrails from the workspace's own rules, repos and deny lists. */
export function useGuardrailSuggestions() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["guardrail-suggestions", workspaceId],
    queryFn: () => fetchSuggestions(workspaceId),
    enabled: !!workspaceId,
  });
}

/**
 * Read the next few rules for a command. The page calls it while rules are
 * left and each pass reads at least one, so it stops on its own when a pass
 * reads none. No toast on failure: the section says it in place.
 */
export function useDraftSuggestions() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: () => draftSuggestions(workspaceId),
    onSuccess: (result) => {
      if (result.drafted === 0) return;
      queryClient.invalidateQueries({
        queryKey: ["guardrail-suggestions", workspaceId],
      });
    },
  });
}

/** Every ready-made guardrail. The same for every workspace, so fetched once. */
export function useGuardrailLibrary() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["guardrail-library", workspaceId],
    queryFn: () => fetchLibrary(workspaceId),
    enabled: !!workspaceId,
    staleTime: Infinity,
  });
}

/**
 * "Add": a library entry or a suggestion becomes a guardrail that blocks right
 * away. The server builds it from its own copy;
 * this sends only the key.
 *
 * Undo instead of a confirm. Adding is one press, so taking it back is
 * one press too, from the toast that says it happened.
 */
export function useAddGuardrail() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const refresh = (): Promise<unknown> =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] }),
      queryClient.invalidateQueries({
        queryKey: ["guardrail-suggestions", workspaceId],
      }),
    ]);

  return useMutation({
    mutationFn: ({ key }: { key: string; command: string }) =>
      acceptSuggestions(workspaceId, [key]),
    // Awaited, so the card stays "Adding…" until the list that says it is
    // on has landed, instead of flashing back to Add in between.
    onSuccess: async (result, { command }) => {
      await refresh();
      const created = result.created[0];
      if (!created) {
        toastError(`${command} is already on.`);
        return;
      }
      toast.success(
        `Blocking ${command}. Your agents are refused it ${GUARDRAIL_PICKUP}.`,
        {
          duration: 8000,
          action: {
            label: "Undo",
            onClick: () => {
              deleteGuardrail(workspaceId, created.id)
                .then(refresh)
                .catch((error: unknown) =>
                  toastApiError(
                    `Couldn't undo blocking ${command}`,
                    error,
                    "undo accepted guardrail suggestion",
                  ),
                );
            },
          },
        },
      );
    },
    onError: (error: unknown, { command }) => {
      toastApiError(
        `Couldn't block ${command}`,
        error,
        "accept guardrail suggestion",
      );
    },
  });
}

/** Watch, Ask first or Block: the three rungs, in a person's words. */
export const MODE_CHOICES: readonly { mode: GuardrailMode; label: string }[] = [
  { mode: "OBSERVE", label: "Watch" },
  { mode: "HOLD", label: "Ask first" },
  { mode: "BLOCK", label: "Block" },
];

/**
 * "Block it" on a rule agents ignore: the command they ran becomes a
 * guardrail at the chosen mode, through the same create and mode calls as
 * the Guardrails page and `harbor guardrails add "<command>" [hold|block]`.
 * One toast says what happened, with Undo, which deletes it again.
 */
export function useBlockCommand() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const refresh = (): Promise<unknown> =>
    queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] });

  return useMutation({
    mutationFn: async ({
      mode,
      ...input
    }: CreateCommandGuardrailInput & { mode: GuardrailMode }) => {
      const made = await createGuardrail(workspaceId, input);
      // Every new rule is born watching; one more call moves it up.
      return mode === "OBSERVE"
        ? made
        : setGuardrailMode(workspaceId, made.id, mode);
    },
    onSuccess: async (made, { command }) => {
      await refresh();
      toast.success(
        made.mode === "OBSERVE"
          ? `Watching ${command}. It counts each run and stops nothing.`
          : made.mode === "HOLD"
            ? `Asking first. A person confirms each ${command}, starting ${GUARDRAIL_PICKUP}.`
            : `Blocking ${command}. Your agents are refused it ${GUARDRAIL_PICKUP}.`,
        {
          duration: 8000,
          action: {
            label: "Undo",
            onClick: () => {
              deleteGuardrail(workspaceId, made.id)
                .then(refresh)
                .catch((error: unknown) =>
                  toastApiError(
                    `Couldn't undo ${command}`,
                    error,
                    "undo block command",
                  ),
                );
            },
          },
        },
      );
    },
    onError: (error: unknown, { command }) => {
      toastApiError(`Couldn't block ${command}`, error, "block command");
    },
  });
}

/** "Not for us": not offered again, and a reason goes to Review as a rule. */
export function useDismissSuggestion() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: ({ key, note }: { key: string; note: string | null }) =>
      dismissSuggestion(workspaceId, key, note),
    onSuccess: (result) => {
      queryClient.invalidateQueries({
        queryKey: ["guardrail-suggestions", workspaceId],
      });
      toast.success(
        result.proposalId
          ? "Not suggested again. Your reason is in Review as a proposed rule."
          : "Not suggested again.",
      );
    },
    onError: (error: unknown) => {
      toastApiError(
        "Couldn't dismiss the suggestion",
        error,
        "dismiss guardrail suggestion",
      );
    },
  });
}

/** One server the approved-servers list stopped or counted, from its fires. */
export interface OffListServer {
  readonly name: string;
  /** Fires that stopped a call (Block or Hold at the time). */
  readonly stopped: number;
  /** Fires that only counted a call (Observe at the time). */
  readonly counted: number;
  readonly lastAt: string;
  /** False when the name approves nothing: an older Harbor's tool name, or a name with a part cut out. */
  readonly approvable: boolean;
}

/**
 * `GET`/`POST …/guardrails/approved-servers`: the list (rule B), and the
 * servers its fires say ran without being on it. The server owns the checks
 * (`backend/src/lib/guardrails/approved-servers.ts`), so this page and
 * `harbor guardrails servers` refuse the same names.
 */
export interface ApprovedServersView {
  /** The list's row; null before the workspace allows its first server. */
  guardrail: Guardrail | null;
  servers: string[];
  offList: OffListServer[];
}

const approvedServersKey = (workspaceId: string) =>
  ["guardrail-approved-servers", workspaceId] as const;

export function useApprovedServers() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: approvedServersKey(workspaceId),
    queryFn: async () => {
      const res = await api.get<{
        success: boolean;
        data: ApprovedServersView;
      }>(`${basePath(workspaceId)}/approved-servers`);
      return res.data.data;
    },
    enabled: !!workspaceId,
  });
}

/** Allow one server, or take one off the list. */
export function useEditApprovedServers() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: async (
      edit: { add: string } | { remove: string },
    ): Promise<ApprovedServersView> => {
      const res = await api.post<{
        success: boolean;
        data: ApprovedServersView;
      }>(`${basePath(workspaceId)}/approved-servers`, edit);
      return res.data.data;
    },
    onSuccess: (view, edit) => {
      queryClient.setQueryData(approvedServersKey(workspaceId), view);
      queryClient.invalidateQueries({ queryKey: ["guardrails", workspaceId] });
      // The first server allowed makes the list, which watches before it stops anything.
      toast.success(
        "add" in edit && view.servers.length === 1
          ? "Watching. It will count what it catches and refuse nothing."
          : "Saved.",
      );
    },
    onError: (error: unknown) => {
      toastApiError(
        "Couldn't change the approved servers",
        error,
        "edit approved servers",
      );
    },
  });
}
