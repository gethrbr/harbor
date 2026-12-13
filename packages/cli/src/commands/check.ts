// `harbor check "<command>"`
//
// Ask the guardrails about a command without running it. Until this existed the
// only way to learn whether a rule stopped something was to have an agent try it. This
// runs the hook's own resolver and matcher on the string, in this repo, with this
// machine's rules, and prints what the agent would be told: the rule, its mode and its
// reason, or "no rule". Codex's `execpolicy check` and dcg's `explain` answer the same
// question for their own policies.
//
// Local only: no request, no ledger row. A check is a question, not a fire.

import { activeRules, fileFamily, guardrail, resolveCommand, type MachineRule } from '../guardrail-rules.js';
import { effectiveOrigin } from '../origin.js';
import { printable, printableLines } from '../printable.js';
import { readSyncedConfig } from '../state.js';
import { replayHistory, tooWide } from './guardrail-test.js';
import { NotARepoError, outsideReposNote } from './bind.js';

/** The window `check` looks back over when it asks whether an OBSERVE rule is drawn too wide. */
const WIDE_WINDOW_DAYS = 30;

export interface CheckOptions {
  readonly cwd: string;
  readonly command: string;
}

export interface CheckMatch {
  readonly ruleId: string;
  readonly mode: string;
  /** What the agent would read, word for word. */
  readonly reason: string;
  /** An OBSERVE rule that fired in most sessions over the last 30 days. */
  readonly tooWide: { readonly sessionsMatched: number; readonly sessions: number } | null;
}

export interface CheckResult {
  readonly command: string;
  readonly originUrl: string;
  readonly matches: readonly CheckMatch[];
  /** Whether this machine stops a command at all (`toolGuard` in synced-origins.json). */
  readonly toolGuard: boolean;
}

export class NoCommandError extends Error {
  constructor() {
    super('Name the command to check, quoted: harbor check "git push --force origin main"');
    this.name = 'NoCommandError';
  }
}

/**
 * `check` in a folder no repo holds. A NotARepoError, so it prints as one, but in words about
 * guardrails: "nothing to bind" is `bind`'s answer, not this command's.
 */
export class NoRepoToCheckError extends NotARepoError {
  constructor(cwd: string, note: string | undefined) {
    super(cwd, note);
    this.message =
      `${cwd} is not in a git repo with a remote, and guardrails follow a repo, so none applies here. ` +
      'Run harbor check inside a repo to see what its rules would do.' + (note ? `\n${note}` : '');
    this.name = 'NoRepoToCheckError';
  }
}

export async function runCheck(opts: CheckOptions): Promise<CheckResult> {
  const command = opts.command.trim();
  if (command === '') throw new NoCommandError();
  // Read first: in a folder with no remote, the hooks match the rules of the Space the
  // workspace sends work outside a repo to, and so does this.
  const config = await readSyncedConfig();
  const originUrl = effectiveOrigin(opts.cwd, config?.origins ?? []);
  if (originUrl === '') throw new NoRepoToCheckError(opts.cwd, outsideReposNote(config, opts.cwd));

  const active = activeRules(originUrl);
  const seen = new Map<string, MachineRule>();
  for (const call of resolveCommand(command, opts.cwd)) {
    for (const rule of guardrail.candidatesFor(call, active.command, command)) seen.set(rule.id, rule);
  }

  // Only an OBSERVE match is replayed: that is the rule somebody is about to arm, and
  // the replay costs a read of 30 days of transcripts, which a held or blocked rule's
  // answer does not need.
  const observing = [...seen.values()].filter((r) => guardrail.modeOf(r) === 'observe');
  const wide = new Map<string, { sessionsMatched: number; sessions: number }>();
  if (observing.length > 0) {
    const replay = await replayHistory({ command: observing, file: [], mcp: [] }, WIDE_WINDOW_DAYS);
    for (const r of replay.rules) {
      if (tooWide(r)) wide.set(r.ruleId, { sessionsMatched: r.sessionsMatched, sessions: r.sessions });
    }
  }

  return {
    command,
    originUrl,
    toolGuard: config?.toolGuard === true,
    matches: [...seen.values()].map((rule) => ({
      ruleId: rule.id,
      mode: guardrail.modeOf(rule),
      reason: guardrail.reasonFor(rule, { asks: guardrail.modeOf(rule) === 'hold', cwd: opts.cwd }),
      tooWide: wide.get(rule.id) ?? null,
    })),
  };
}

/** How a file was changed, as the file rules tell writes apart: `edit` an existing file, `write` a new one. */
export type FileChangeTool = 'edit' | 'write';

export interface FileTarget {
  readonly path: string;
  readonly tool: FileChangeTool;
}

export interface FileCheckMatch {
  readonly ruleId: string;
  readonly mode: string;
  /** The rule in its own words: a synced rule's title, or a built-in rule's reason. */
  readonly rule: string;
}

export interface FileCheckResult {
  readonly originUrl: string;
  readonly toolGuard: boolean;
  /** Only the files a rule matches, in the order asked. */
  readonly files: readonly { readonly path: string; readonly matches: readonly FileCheckMatch[] }[];
}

/** Files checked at most in one call: a bigger change is checked in its first 2,000. */
export const FILE_CHECK_MAX = 2_000;

export class NoFilesError extends Error {
  constructor() {
    super('Name the files to check after a bare --: harbor check --files -- src/db/migration.sql write:.env.local');
    this.name = 'NoFilesError';
  }
}

/**
 * The files `harbor check --files` was asked about. Each word is a path, from `cwd` or
 * absolute, checked as an edit of a file that exists; `write:<path>` checks it as a new
 * file, and `edit:<path>` says the default out loud. The rules tell the two apart: adding
 * a migration is the right move, editing one that already ran is not.
 */
export function fileTargets(words: readonly string[]): FileTarget[] {
  return words.flatMap((word): FileTarget[] => {
    const tool: FileChangeTool = word.startsWith('write:') ? 'write' : 'edit';
    const path = word.replace(/^(?:write|edit):/, '');
    return path === '' ? [] : [{ path, tool }];
  });
}

/**
 * Which file rules in force here match a change to each file: the hook's own file
 * matcher, on this machine's rules, so the answer is the one the guard gives an agent
 * that writes the file. Every rule that is turned on counts, whatever its mode; a
 * built-in rule nobody turned on matches nothing. Local only, like `check`.
 */
export async function runFileCheck(opts: { readonly cwd: string; readonly files: readonly FileTarget[] }): Promise<FileCheckResult> {
  if (opts.files.length === 0) throw new NoFilesError();
  const config = await readSyncedConfig();
  const originUrl = effectiveOrigin(opts.cwd, config?.origins ?? []);
  if (originUrl === '') throw new NoRepoToCheckError(opts.cwd, outsideReposNote(config, opts.cwd));
  const rules = activeRules(originUrl).file;
  const files: { path: string; matches: FileCheckMatch[] }[] = [];
  if (rules.length > 0) {
    for (const target of opts.files.slice(0, FILE_CHECK_MAX)) {
      const call = {
        tool: target.tool === 'write' ? 'Write' : 'Edit',
        path: fileFamily.absolutePath(target.path, opts.cwd),
        cwd: opts.cwd,
      };
      const matches = fileFamily.fileCandidatesFor(call, rules).map((rule) => ({
        ruleId: rule.id,
        mode: guardrail.modeOf(rule),
        rule: typeof rule.why === 'string' && rule.why.trim() !== '' ? rule.why.trim() : rule.id,
      }));
      if (matches.length > 0) files.push({ path: target.path, matches });
    }
  }
  return { originUrl, toolGuard: config?.toolGuard === true, files };
}

export function renderFileCheck(result: FileCheckResult): string {
  if (result.files.length === 0) return 'No file rule in this repo matches these changes.';
  const lines: string[] = [];
  for (const file of result.files) {
    lines.push(printable(file.path));
    for (const match of file.matches) lines.push(`    ${printable(match.ruleId)} (${match.mode}): ${printable(match.rule)}`);
  }
  return lines.join('\n');
}

const EFFECT = {
  observe: 'it runs, and the call is counted',
  hold: 'Claude Code pauses and asks the person at the keyboard; Codex, Cursor and Copilot refuse it with a code a person lifts',
  block: 'it is refused',
} as const;

export function renderCheck(result: CheckResult): string {
  if (result.matches.length === 0) {
    return `No guardrail in this repo matches:\n\n    ${result.command}`;
  }
  const lines: string[] = [];
  for (const match of result.matches) {
    const effect = EFFECT[match.mode as keyof typeof EFFECT] ?? EFFECT.observe;
    const here =
      match.mode !== 'observe' && !result.toolGuard
        ? ' Guardrails are off on this machine (`toolGuard: false`), so here it would only be counted.'
        : '';
    // A synced rule brings its id and its words from the server, so both print clean.
    lines.push(`${printable(match.ruleId)} (${match.mode}): ${effect}.${here}`);
    if (match.mode !== 'observe') {
      const reason = printableLines(match.reason).split('\n');
      lines.push('', 'The agent would read:', '', ...reason.map((l) => (l === '' ? '' : `    ${l}`)));
    }
    if (match.tooWide !== null) {
      lines.push(
        '',
        `It matched in ${match.tooWide.sessionsMatched} of ${match.tooWide.sessions} sessions over the last ${WIDE_WINDOW_DAYS} days on this machine. Blocking it as drawn stops most sessions; narrow it first.`
      );
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
