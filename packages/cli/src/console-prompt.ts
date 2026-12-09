// The one question the console commands ask before a step the server cannot
// undo: deleting a guardrail, archiving a how-to. Enter, Ctrl+C or a closed
// input all mean no.

import { createInterface } from 'node:readline/promises';

import type { SpacePromptIo } from './space-choice.js';

/** Thrown when a step that cannot be undone has no terminal to ask in and no `--yes`. */
export class ConfirmNeededError extends Error {
  constructor(command: string) {
    super(`This cannot be undone, and there is no terminal to ask in. To go ahead anyway: ${command} --yes`);
    this.name = 'ConfirmNeededError';
  }
}

/** Asks `question [y/N]`; true only for y or yes. */
export async function askYes(
  question: string,
  io: SpacePromptIo = { input: process.stdin, output: process.stderr }
): Promise<boolean> {
  const rl = createInterface({ input: io.input, output: io.output, terminal: io.terminal });
  const closed = new Promise<null>((resolve) => rl.once('close', () => resolve(null)));
  rl.once('SIGINT', () => rl.close());
  try {
    const answer = await Promise.race([rl.question(`${question} [y/N] `), closed]);
    return answer !== null && /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Whether to go ahead with a step that cannot be undone: `--yes` says so, a
 * terminal is asked, and anything else stops with the line to run.
 */
export async function confirmed(
  opts: { readonly yes: boolean; readonly interactive: boolean; readonly io?: SpacePromptIo },
  question: string,
  command: string
): Promise<boolean> {
  if (opts.yes) return true;
  if (!opts.interactive) throw new ConfirmNeededError(command);
  return askYes(question, opts.io);
}

/** What a `[Y/n]` answer says: Enter, y or yes is yes; n or no is no; anything else is not an answer. */
export function readYesByDefault(answer: string): boolean | null {
  const said = answer.trim();
  if (/^(y|yes)?$/i.test(said)) return true;
  if (/^(n|no)$/i.test(said)) return false;
  return null;
}

/**
 * Asks a `[Y/n]` question until the answer is a yes or a no. A stray key (a
 * second keyboard layout types `ʋ` or `ט` for `y`) is asked again, never read
 * as a no. `null` when nobody answered: the input closed.
 */
export async function askYesByDefault(
  ask: (prompt: string) => Promise<string | null>,
  question: string
): Promise<boolean | null> {
  let prompt = question;
  for (;;) {
    const answer = await ask(prompt);
    if (answer === null) return null;
    const yes = readYesByDefault(answer);
    if (yes !== null) return yes;
    prompt = 'Please type y or n (Enter is yes). [Y/n] ';
  }
}

/** What a `[y/N]` answer says: y or yes is yes; Enter, n or no is no; anything else is not an answer. */
export function readNoByDefault(answer: string): boolean | null {
  const said = answer.trim();
  if (/^(y|yes)$/i.test(said)) return true;
  if (/^(n|no)?$/i.test(said)) return false;
  return null;
}

/**
 * Asks a `[y/N]` question until the answer is a yes or a no. Enter is no, for a
 * step nobody should take by pressing Enter through an install. A stray key is
 * asked again, never read as either. `null` when nobody answered: the input closed.
 */
export async function askNoByDefault(
  ask: (prompt: string) => Promise<string | null>,
  question: string
): Promise<boolean | null> {
  let prompt = question;
  for (;;) {
    const answer = await ask(prompt);
    if (answer === null) return null;
    const yes = readNoByDefault(answer);
    if (yes !== null) return yes;
    prompt = 'Please type y or n (Enter is no). [y/N] ';
  }
}
