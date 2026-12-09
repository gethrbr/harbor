/**
 * Whether a guardrail that is on already catches a library command, so the
 * library row says "On, as git push --force -f" instead of a misleading Off
 * (proof, 2026-12-07: a 0.7.7 page made "git push --force -f", and the
 * library's "git push --force" still read Off, with an Add that would make a
 * second rule for the same command).
 *
 * The same reading the hook does (`matches` in
 * `packages/cli/src/hooks/_guardrail.mjs`), cut down to what a library
 * command spells: the program, the subcommand words from the first word that
 * is not a flag, every `flags` present, one of `anyFlags`, none of
 * `notFlags`, a short flag also inside a cluster (`-r` in `-rf`), and the
 * hook's canonical spellings (`rm -R`/`--recursive` is `rm -r`, a `+ref`
 * push is `--force`). A placeholder such as `<files>` counts as an operand.
 */
import {
  type CommandMatcher,
  type Guardrail,
  isCommandMatcher,
  targetWords,
} from "@/lib/api/guardrails";
import { KM_ONE } from "@/lib/constants/km-names";

function isFlag(token: string): boolean {
  return token.startsWith("-") && token !== "--";
}

function hasFlag(argv: readonly string[], flag: string): boolean {
  if (argv.includes(flag)) return true;
  if (flag.startsWith("--") && argv.some((a) => a.startsWith(`${flag}=`))) {
    return true;
  }
  if (!/^-[A-Za-z]$/.test(flag)) return false;
  const letter = flag[1];
  return argv.some(
    (a) => /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(letter),
  );
}

/** The hook's canonical spellings that a library command can carry. */
function canonical(program: string, argv: readonly string[]): string[] {
  if (
    program === "rm" &&
    argv.some((a) => a === "--recursive" || /^-[A-Za-z]*R/.test(a))
  ) {
    return [...argv, "-r"];
  }
  if (
    program === "git" &&
    argv[0] === "push" &&
    argv.some((a) => /^\+\S/.test(a))
  ) {
    return [...argv, "--force"];
  }
  return [...argv];
}

/** Whether `matcher` would refuse `command` as the library spells it. */
export function catchesCommand(
  matcher: CommandMatcher,
  command: string,
): boolean {
  const [program, ...rest] = command.trim().split(/\s+/);
  if (!program) return false;
  const base = matcher.program.split("/").pop() ?? matcher.program;
  if (base !== program) return false;
  const argv = canonical(program, rest);
  const wanted = matcher.argv ?? [];
  // The subcommand words, consecutive, from the first word that is not a flag.
  const start = argv.findIndex((a) => !isFlag(a));
  let after = start < 0 ? argv.length : start;
  if (wanted.length > 0) {
    if (start < 0) return false;
    for (const [at, word] of wanted.entries()) {
      if (argv[start + at] !== word) return false;
    }
    after = start + wanted.length;
  }
  if (matcher.afterToken) {
    const at = argv.indexOf(matcher.afterToken);
    if (at < 0) return false;
    after = at + 1;
  }
  if (matcher.flags && !matcher.flags.every((f) => hasFlag(argv, f)))
    return false;
  if (matcher.anyFlags && !matcher.anyFlags.some((f) => hasFlag(argv, f))) {
    return false;
  }
  if (matcher.notFlags?.some((f) => hasFlag(argv, f))) return false;
  if (typeof matcher.minPositional === "number") {
    const operands = argv.slice(after).filter((a) => !isFlag(a) && a !== "--");
    if (operands.length < matcher.minPositional) return false;
  }
  return true;
}

/**
 * Why a guardrail that matches a command still does not stop it everywhere
 * the library's Add would: null when it does.
 *
 * Add makes a workspace-wide rule, so only a rule that refuses (Block or
 * Hold), reaches the machines, applies in every project and to every target
 * counts as the same thing. Anything less keeps Add and says what it does.
 */
function shortfall(guardrail: Guardrail): string | null {
  const as = guardrailCommand(guardrail);
  if (guardrail.mode === "OBSERVE") {
    return `A ${KM_ONE.blocked} on ${as} watches this in Observe; it does not stop it.`;
  }
  if (guardrail.servedToMachines === false) {
    return `A ${KM_ONE.blocked} on ${as} matches this, but no machine gets it until its pattern is edited.`;
  }
  if (guardrail.spaceId !== null) {
    const where = guardrail.space?.name;
    return where
      ? `A ${KM_ONE.blocked} on ${as} stops this only in the ${where} Space.`
      : `A ${KM_ONE.blocked} on ${as} stops this only in one Space.`;
  }
  const { matcher } = guardrail;
  if (isCommandMatcher(matcher) && (matcher.targetClass?.length ?? 0) > 0) {
    return `A ${KM_ONE.blocked} on ${as} stops this only when it points at ${targetWords(matcher.targetClass ?? [])}.`;
  }
  return null;
}

/** What the rules that are on already do about a library command. */
export type Cover =
  /** One stops it wherever Add would: the row is On through it. */
  | { readonly kind: "covers"; readonly guardrail: Guardrail }
  /** One matches it but stops less: Add stays, with this hint. */
  | {
      readonly kind: "partly";
      readonly guardrail: Guardrail;
      readonly hint: string;
    };

/**
 * The guardrail that already stops this library command, else one that
 * matches it but stops less, else null. Rules made from the entry itself are
 * found by id before this.
 */
export function coverOf(
  command: string,
  guardrails: readonly Guardrail[],
): Cover | null {
  const matching = guardrails.filter(
    (g) => isCommandMatcher(g.matcher) && catchesCommand(g.matcher, command),
  );
  let partly: Cover | null = null;
  for (const guardrail of matching) {
    const hint = shortfall(guardrail);
    if (hint === null) return { kind: "covers", guardrail };
    partly ??= { kind: "partly", guardrail, hint };
  }
  return partly;
}

/** "git push --force -f": how a command guardrail names what it refuses. */
export function guardrailCommand(guardrail: Guardrail): string {
  const { matcher } = guardrail;
  if (!isCommandMatcher(matcher)) return guardrail.title;
  return [
    matcher.program,
    ...(matcher.argv ?? []),
    ...(matcher.flags ?? []),
    ...(matcher.anyFlags ?? []),
  ]
    .filter((token) => token !== "")
    .join(" ");
}
