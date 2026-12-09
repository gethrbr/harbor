/**
 * A command as a person types it ("git push --force"), read into the
 * command matcher the guardrail hook matches. One reader for every door
 * that adds a guardrail from a typed command: Needs you's Block, the
 * library's "commands your agents ran against a rule", and
 * `harbor guardrails add "<command>"`.
 */
import { AppError } from '@/middleware/error-handler';

/** A `type`, not an interface, so it is stored as JSON as it is (an implicit index signature). */
export type TypedCommandMatcher = {
  id: string;
  program: string;
  argv?: string[];
  flags?: string[];
};

/**
 * "git add -A" as a command matcher, read the way the guardrail hook reads a
 * command: the program, its leading words, and its flags ("-A" is a flag, not
 * a word, so the block stops `git add -A` and never a plain `git add`). A
 * `<placeholder>` or anything after it is left out.
 *
 * `id` names a new rule. An edit keeps the rule's own id (`existingId`),
 * because the fires are counted under it.
 */
export function commandMatcher(
  pattern: string,
  existingId?: string
): TypedCommandMatcher {
  const [program, ...rest] = pattern.trim().split(/\s+/);
  const argv: string[] = [];
  const flags: string[] = [];
  for (const token of rest) {
    if (token.includes('*') || token.startsWith('<')) break;
    if (token.startsWith('-')) {
      const flag = token.split('=')[0] ?? token;
      if (flags.length < 6 && flag.length > 1) flags.push(flag);
    } else if (argv.length < 4 && /^\w[\w:.@/-]{0,79}$/.test(token)) {
      argv.push(token);
    } else {
      break;
    }
  }
  if (!program) {
    throw new AppError(
      'This block names no command, so Harbor cannot make it.',
      400
    );
  }
  if (program.length > 80) {
    throw new AppError(
      `"${program.slice(0, 40)}…" is longer than any program name. Type the command as you would run it, for example: git push --force.`,
      400
    );
  }
  const id =
    existingId ??
    `knowledge-${[program, ...argv, ...flags]
      .join('-')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '')}`.slice(0, 120);
  return {
    id,
    program,
    ...(argv.length > 0 ? { argv } : {}),
    ...(flags.length > 0 ? { flags } : {}),
  };
}
