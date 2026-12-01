// `harbor spaces`: the Spaces settings page in the terminal. List, add, rename
// and delete.
//
// Deleting a Space deletes the rules and memories filed in it (the
// schema cascades them), so `rm` says so and asks for the Space's name typed
// back, as the web app's dialog does. With no terminal it needs `--yes`.

import { createInterface } from 'node:readline/promises';

import { createSpace, listSpaces, listRepoBindings, type Space } from '../api.js';
import { deleteSpace, listKnowledge, renameSpace, signedInSession } from '../console-api.js';
import { findSpaceByName, plural } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { printable } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const SPACES_ACTIONS = ['list', 'add', 'rename', 'rm'] as const;
export type SpacesAction = (typeof SPACES_ACTIONS)[number];

export interface SpacesOptions {
  readonly endpoints: Endpoints;
  readonly action: SpacesAction;
  readonly args: readonly string[];
  readonly interactive: boolean;
  /** `rm --yes`: delete with no question, for a script. */
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
}

export interface SpaceLine {
  readonly id: string;
  readonly name: string;
  readonly repos: number;
  readonly rules: number;
}

export interface SpacesResult {
  readonly action: SpacesAction;
  readonly spaces: readonly SpaceLine[];
  readonly done: string | null;
}

export class SpacesUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpacesUsageError';
  }
}

export const SPACES_USAGE = [
  'harbor spaces                        list them, with their repos and rules',
  'harbor spaces add <name>',
  'harbor spaces rename <name> <new name>',
  'harbor spaces rm <name>              deletes it and the rules filed in it',
].join('\n');

export async function runSpaces(opts: SpacesOptions): Promise<SpacesResult> {
  const session = await signedInSession(opts.endpoints);
  const spaces = await listSpaces(session.apiUrl, session.token, session.workspaceId);
  const named = (wanted: string | undefined, usage: string): Space => {
    if (!wanted) throw new SpacesUsageError(usage);
    const space = findSpaceByName(spaces, wanted);
    if (!space) {
      throw new SpacesUsageError(
        `No Space named "${wanted}". Your Spaces: ${spaces.map((p) => p.name).join(', ') || '(none)'}`
      );
    }
    return space;
  };

  switch (opts.action) {
    case 'list': {
      const [bindings, knowledge] = await Promise.all([
        listRepoBindings(session.apiUrl, session.token, session.workspaceId),
        listKnowledge(session, 'ACTIVE'),
      ]);
      return {
        action: 'list',
        done: null,
        spaces: spaces.map((p) => ({
          id: p.id,
          name: p.name,
          repos: bindings.filter((b) => b.spaceId === p.id).length,
          rules: knowledge.filter((k) => k.spaceId === p.id).length,
        })),
      };
    }
    case 'add': {
      const name = opts.args.join(' ').trim();
      if (name === '') throw new SpacesUsageError('harbor spaces add <name>');
      const existing = findSpaceByName(spaces, name);
      if (existing) return { action: 'add', spaces: [], done: `There is already a Space "${existing.name}".` };
      const made = await createSpace(session.apiUrl, session.token, session.workspaceId, name);
      return {
        action: 'add',
        spaces: [],
        done: `Made Space "${made.name}". Put a repo in it: run \`harbor bind\` in the repo.`,
      };
    }
    case 'rename': {
      const [from, ...rest] = opts.args;
      const space = named(from, 'harbor spaces rename <name> <new name>');
      const name = rest.join(' ').trim();
      if (name === '') throw new SpacesUsageError('harbor spaces rename <name> <new name>');
      await renameSpace(session, space, name);
      return { action: 'rename', spaces: [], done: `Renamed Space "${space.name}" to "${name}".` };
    }
    case 'rm': {
      const space = named(opts.args.join(' ').trim() || undefined, 'harbor spaces rm <name>');
      if (!opts.yes) {
        if (!opts.interactive) {
          throw new SpacesUsageError(
            `Deleting Space "${space.name}" deletes the rules and memories filed in it. ` +
              `With no terminal to confirm on, run it with --yes: harbor spaces rm "${space.name}" --yes`
          );
        }
        const confirmed = await confirmDelete(space, spaces.length === 1, opts.io);
        if (!confirmed) return { action: 'rm', spaces: [], done: `Kept Space "${space.name}".` };
      }
      await deleteSpace(session, space);
      return {
        action: 'rm',
        spaces: [],
        done: `Deleted Space "${space.name}". Its repos are still on, in no Space now.`,
      };
    }
  }
}

/** What the web app's delete dialog says, and the name typed back. */
async function confirmDelete(
  space: Space,
  isLast: boolean,
  io: SpacePromptIo = { input: process.stdin, output: process.stderr }
): Promise<boolean> {
  const rl = createInterface({ input: io.input, output: io.output, terminal: io.terminal });
  const closed = new Promise<null>((resolve) => rl.once('close', () => resolve(null)));
  rl.once('SIGINT', () => rl.close());
  try {
    io.output.write(
      [
        `Delete Space "${printable(space.name)}"? This cannot be undone. It deletes:`,
        '  - the rules and memories filed in this Space',
        'Repos in it stay on, in no Space. Knowledge for all Spaces is untouched.',
        ...(isLast ? ['This is the last Space: what is added next goes to all Spaces.'] : []),
        '',
      ].join('\n')
    );
    const answer = await Promise.race([rl.question('Type the Space name to delete it: '), closed]);
    return answer !== null && answer.trim() === space.name;
  } finally {
    rl.close();
  }
}

export function renderSpaces(result: SpacesResult): string {
  // A Space's name was typed by a person, off the server, so every sentence is printed clean.
  if (result.done !== null) return printable(result.done);
  if (result.spaces.length === 0) return 'No Spaces yet. Make one: harbor spaces add <name>';
  const names = result.spaces.map((s) => printable(s.name));
  const width = Math.max(...names.map((n) => n.length));
  const lines = result.spaces.map(
    (s, i) => `  ${names[i]!.padEnd(width)}  ${plural(s.repos, 'repo').padEnd(8)}  ${plural(s.rules, 'rule')}`
  );
  return [...lines, '', 'Add:  harbor spaces add <name>   Rename:  harbor spaces rename <name> <new name>'].join('\n');
}
