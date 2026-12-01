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
