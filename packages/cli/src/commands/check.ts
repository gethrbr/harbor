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

import { activeRules, guardrail, resolveCommand, type MachineRule } from '../guardrail-rules.js';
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
