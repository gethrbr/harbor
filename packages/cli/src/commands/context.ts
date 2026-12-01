// `harbor context`: what this machine pays for on every turn, and who put it
// there. The always-on context budget is hard to see and to attribute; this
// prints it, line by line.
//
// Like `harbor doctor`, it prints no number it did not measure. Two of its five
// lines cannot be measured from files on a laptop, so they show a dash. It also
// says how many of the skills Harbor manages, even when that is few.

import { gitRoot } from '../origin.js';
import {
  measureContext,
  type BudgetLine,
  type ContextBudget,
  type Owner,
  type SkillEntry,
} from '../context-budget.js';

export interface ContextOptions {
  readonly cwd: string;
  /** List every skill and its owner, not just the totals. */
  readonly verbose?: boolean;
}

export interface ContextResult extends ContextBudget {
  /** The checkout that was priced alongside the home, if the cwd is one. */
  readonly repoPath: string | null;
  readonly verbose: boolean;
}

export async function runContext(opts: ContextOptions): Promise<ContextResult> {
  // `gitRoot`, never the cwd: run from `packages/cli`, the cwd would price
  // `packages/cli/CLAUDE.md` and report a repo lane of zero for a checkout that has
  // agent files at its root, and "no files" and "wrong folder" look the same.
  // `null` when this is not a repository at all.
  const repoPath = gitRoot(opts.cwd);
  const budget = await measureContext({ repoPath });
  return { ...budget, repoPath, verbose: opts.verbose === true };
}

/** `13,400` - grouped, because five digits unseparated are unreadable in a column. */
function figure(tokens: number): string {
  return tokens.toLocaleString('en-US');
}

const OWNER_LABEL: Record<Owner, string> = {
  harbor: 'harbor',
  'other-tool': 'other tool',
  nobody: 'unowned',
};

/**
 * One line of the meter.
 *
 * The dash is a first-class rendering, not a fallback. ` - ` in the token
 * column with the reason beside it is the whole point: a reader must be
 * able to tell *this costs nothing* from *we cannot see what this costs*, and a
 * `0` collapses the two into the more flattering one.
 */
function renderLine(line: BudgetLine, width: number): string {
  const count = line.count === null ? '' : ` (${line.count})`;
  const label = `${line.label}${count}`.padEnd(width);
  const cost =
    line.tokens === null ? '-'.padStart(9) : `~${figure(line.tokens)}`.padStart(9);
  const tail = line.unmeasured ?? line.note ?? '';
  return `    ${label} ${cost}${tail ? `   ${tail}` : ''}`;
}

export function renderContext(result: ContextResult): string {
  const width = Math.max(
    ...result.lines.map(
      (line) => `${line.label}${line.count === null ? '' : ` (${line.count})`}`.length
    )
  );

  const out: string[] = [];

  // `at least`, and it is not hedging. Two of five lines cannot be
  // measured from disk, so the sum of the rest is a FLOOR. A header that said
  // `~19,400 tok / turn` over a table containing two dashes would be a precise
  // number that is definitely wrong, which is worse than the range.
  const header =
    result.unmeasuredLines > 0
      ? `at least ~${figure(result.measuredTokens)} tok / turn`
      : `~${figure(result.measuredTokens)} tok / turn`;
  out.push(`  always-on budget on this machine   ${header}`);

  for (const line of result.lines) out.push(renderLine(line, width));

  const { harbor, nobody } = result.ownership;
  const other = result.ownership['other-tool'];
  const indexed = result.skills.length - result.undiscoverable;
  out.push('');
  out.push(
    `  managed by harbor: ${harbor} of ${indexed} · unowned: ${nobody} · other tools: ${other}`
  );
  // The finding, not a footnote - see `SkillEntry.undiscoverable`. These are
  // files sitting in a skills directory that nothing can ever choose, which
  // reads as coverage on every surface that counts files.
  if (result.undiscoverable > 0) {
    out.push(
      `  ${result.undiscoverable} more file${result.undiscoverable === 1 ? '' : 's'} in a skills root carry no description: write one, or they are shelf-ware`
    );
  }

  if (result.repoPath === null) {
    // Stated, because the number changes inside a checkout and a reader who
    // ran this from their home directory would otherwise compare two different
    // measurements without knowing it.
    out.push('  (home only: run this inside a repository to price its lane too)');
  }

  if (result.verbose && result.skills.length > 0) {
    out.push('');
    const nameWidth = Math.max(...result.skills.map((s) => s.name.length));
    for (const skill of sortedSkills(result.skills)) {
      // `×3 roots` is printed because the totals above are now DISTINCT
      // skills, and a reader counting files in `~/.claude/skills` would
      // otherwise find more of them than this list admits to. It names the gap
      // instead of leaving them to discover it. `SkillEntry.copies`.
      const copies = skill.copies > 1 ? `   ×${skill.copies} roots` : '';
      out.push(
        `    ${skill.name.padEnd(nameWidth)} ${`~${figure(skill.tokens)}`.padStart(7)}   ${OWNER_LABEL[skill.owner]}${skill.undiscoverable ? '   no description' : ''}${copies}`
      );
    }
  }

  return out.join('\n');
}

/**
 * Most expensive first.
 *
 * Because the list exists to be ACTED on. Alphabetical is what a file
 * listing gives you for free and is exactly the order in which nobody finds the
 * 400-token skill they have never used. Ties break by name so the output is
 * stable between runs on one machine.
 */
function sortedSkills(skills: readonly SkillEntry[]): SkillEntry[] {
  return [...skills].sort(
    (a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)
  );
}

/** `--json`: the same measurement, machine-readable. */
export function contextToJson(result: ContextResult): unknown {
  return {
    measuredTokens: result.measuredTokens,
    // Carried into the JSON too. A consumer that sums `lines[].tokens`
    // without this would build a dashboard that silently understates, which is
    // the terminal renderer's `at least` rule losing its way at the API edge.
    unmeasuredLines: result.unmeasuredLines,
    repoPath: result.repoPath,
    ownership: result.ownership,
    undiscoverable: result.undiscoverable,
    lines: result.lines.map((line) => ({
      id: line.id,
      label: line.label,
      count: line.count,
      tokens: line.tokens,
      ...(line.unmeasured ? { unmeasured: line.unmeasured } : {}),
      ...(line.note ? { note: line.note } : {}),
    })),
    skills: result.skills.map((skill) => ({
      name: skill.name,
      owner: skill.owner,
      tokens: skill.tokens,
      undiscoverable: skill.undiscoverable,
      copies: skill.copies,
      path: skill.path,
    })),
  };
}
