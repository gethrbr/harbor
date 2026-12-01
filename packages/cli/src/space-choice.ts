// Which Space a repo binds into, asked once and in one place.
//
// Two callers, one answer: `harbor init` and `harbor bind` both create a binding.

import { createInterface } from 'node:readline/promises';

import type { Space } from './api.js';
import { printable } from './printable.js';

/** What a shell reports for a run stopped with Ctrl+C: 128 + SIGINT (2). */
export const EXIT_STOPPED = 130;

/** Where the Space question is asked. A parameter only so a test can type into it. */
export interface SpacePromptIo {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  /** Left to readline (the output's `isTTY`) unless given. */
  readonly terminal?: boolean;
}

/** Makes a Space by name, for the question's "a new Space" answer. */
export type CreateSpace = (name: string) => Promise<Space>;

/**
 * Which Space the repo binds into.
 *
 * A Space is where the repo's rules land and what its sessions recall against.
 * On a terminal it is asked, with "a new Space" among the answers when the caller
 * can make one. Enter picks the only Space, or none when there are several. With
 * no terminal the only Space is the answer, and several is left at workspace scope.
 *
 * `current` is for a repo already bound: Enter keeps it where it is (`null`, in
 * no Space), so asking again never moves anything by accident.
 */
export async function pickSpace(
  spaces: readonly Space[],
  interactive: boolean,
  io: SpacePromptIo = { input: process.stdin, output: process.stderr },
  create?: CreateSpace,
  current?: Space | null
): Promise<Space | null> {
  const fallback = current !== undefined ? current : spaces.length === 1 ? spaces[0]! : null;
  if (!interactive || (spaces.length < 2 && create === undefined)) return fallback;
  const rl = createInterface({ input: io.input, output: io.output, terminal: io.terminal });
  try {
    // Each name was typed by a person, off the server, so it is printed clean.
    const lines = spaces.map((p, i) => `  ${i + 1}) ${printable(p.name)}`);
    const newChoice = create ? spaces.length + 1 : null;
    if (newChoice !== null) lines.push(`  ${newChoice}) a new Space`);
    const keep = current !== undefined ? 'keep ' : '';
    lines.push(fallback ? `  Enter) ${keep}${printable(fallback.name)}` : `  Enter) ${keep}none for now`);
    // Ctrl+C means stop, never "no Space". Without this listener readline closes,
    // and the race below would take that for an empty answer.
    rl.once('SIGINT', () => {
      io.output.write('\nStopped. Harbor was not turned on in this repo.\n');
      rl.close();
      process.exit(EXIT_STOPPED);
    });
    // EOF (a closed stdin, Ctrl+D) still means nobody answered: what Enter gives.
    const eof = new Promise<null>((resolve) => rl.once('close', () => resolve(null)));
    const ask = (question: string): Promise<string | null> =>
      Promise.race([rl.question(question), eof]);

    let question = `Which Space does this repo belong to?\n${lines.join('\n')}\n> `;
    for (;;) {
      const answer = await ask(question);
      if (answer === null || answer.trim() === '') return fallback;
      question = '> ';
      const n = Number(answer.trim());
      if (Number.isInteger(n) && n >= 1 && n <= spaces.length) return spaces[n - 1]!;
      if (n !== newChoice || create === undefined) {
        io.output.write('Type a number from the list, or Enter.\n');
        continue;
      }
      const name = (await ask('Name of the new Space: '))?.trim();
      if (name === undefined) return fallback;
      if (name === '') continue;
      // A name that is already a Space means that Space, not a second one.
      const same = spaces.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (same) return same;
      try {
        return await create(name);
      } catch (err) {
        io.output.write(`${spaceNotMade(err)}\n`);
      }
    }
  } finally {
    rl.close();
  }
}

/** Why the new Space was not made, and what to type instead. */
function spaceNotMade(err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return `The Space was not made (${reason}). Pick one from the list, or try again.`;
}

