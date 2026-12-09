// `harbor spaces`: the app's Spaces page in the terminal. List, add, rename
// and delete Spaces; show a Space's repos, move a repo to another Space, and
// take one out of its Space.
//
// Deleting a Space deletes the rules and memories filed in it (the
// schema cascades them), so `rm` says so and asks for the Space's name typed
// back, as the web app's dialog does. With no terminal it needs `--yes`.

import { createInterface } from 'node:readline/promises';

import { createSpace, listSpaces, listRepoBindings, updateRepoBinding, type Space } from '../api.js';
import { deleteSpace, listKnowledge, renameSpace, signedInSession } from '../console-api.js';
import { findSpaceByName, plural } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { repoOrigin } from '../origin.js';
import { printable } from '../printable.js';
import { readRepoRegistry } from '../repos.js';
import type { SpacePromptIo } from '../space-choice.js';
import { findSpaceRepo, spaceRepos, type SpaceRepo } from '../space-repos.js';

export const SPACES_ACTIONS = ['list', 'add', 'rename', 'rm', 'show', 'move', 'unbind'] as const;
export type SpacesAction = (typeof SPACES_ACTIONS)[number];

export interface SpacesOptions {
  readonly endpoints: Endpoints;
  readonly action: SpacesAction;
  readonly args: readonly string[];
  readonly interactive: boolean;
  /** `rm --yes`: delete with no question, for a script. */
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
  /** Where `.` and a relative path in `move` and `unbind` start from. */
  readonly cwd?: string;
}

export interface SpaceLine {
  readonly id: string;
  readonly name: string;
  readonly repos: number;
  readonly rules: number;
}

/** One repo of a Space, as `harbor spaces show` lists it. */
export interface SpaceRepoLine {
  readonly name: string;
  readonly path: string | null;
  readonly originUrl: string;
}

export interface SpacesResult {
  readonly action: SpacesAction;
  readonly spaces: readonly SpaceLine[];
  readonly done: string | null;
  /** `show`: the Space's repos. Absent from the other actions. */
  readonly repos?: readonly SpaceRepoLine[];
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
  'harbor spaces show <name>            the repos in it, with their folders',
  'harbor spaces move <repo> <space>    moves a bound repo to another Space',
  'harbor spaces unbind <repo>          takes a repo out of its Space; Harbor stays on there',
  '  <repo> is its folder (. for the one you are in), its folder name, or its remote',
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
    case 'show': {
      const space = named(opts.args.join(' ').trim() || undefined, 'harbor spaces show <name>');
      const repos = await boundRepos(session.apiUrl, session.token, session.workspaceId);
      return {
        action: 'show',
        spaces: [],
        done: null,
        repos: repos
          .filter((r) => r.spaceId === space.id)
          .map((r) => ({ name: r.name, path: r.path, originUrl: r.originUrl })),
      };
    }
    case 'move': {
      const [repoName, ...rest] = opts.args;
      const usage = 'harbor spaces move <repo> <space>';
      if (!repoName || rest.join(' ').trim() === '') throw new SpacesUsageError(usage);
      const space = named(rest.join(' ').trim(), usage);
      const repo = await pickRepo(session.apiUrl, session.token, session.workspaceId, repoName, opts.cwd);
      if (repo.spaceId === space.id) {
        return { action: 'move', spaces: [], done: `${repo.name} is already in Space "${space.name}".` };
      }
      await updateRepoBinding(session.apiUrl, session.token, session.workspaceId, repo.bindingId, { spaceId: space.id });
      return { action: 'move', spaces: [], done: `Moved ${repo.name} to Space "${space.name}".` };
    }
    case 'unbind': {
      const wanted = opts.args.join(' ').trim();
      if (wanted === '') throw new SpacesUsageError('harbor spaces unbind <repo>');
      const repo = await pickRepo(session.apiUrl, session.token, session.workspaceId, wanted, opts.cwd);
      if (repo.spaceId === null) {
        return { action: 'unbind', spaces: [], done: `${repo.name} is in no Space already.` };
      }
      const from = spaces.find((p) => p.id === repo.spaceId)?.name ?? null;
      await updateRepoBinding(session.apiUrl, session.token, session.workspaceId, repo.bindingId, { spaceId: null });
      return {
        action: 'unbind',
        spaces: [],
        done: `Took ${repo.name} out of ${from === null ? 'its Space' : `Space "${from}"`}. Harbor stays on there; it reads knowledge for all Spaces.`,
      };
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

/** The workspace's bound repos, with their folders on this machine. */
async function boundRepos(apiUrl: string, token: string, workspaceId: string): Promise<SpaceRepo[]> {
  const [bindings, registry] = await Promise.all([
    listRepoBindings(apiUrl, token, workspaceId),
    readRepoRegistry(),
  ]);
  return spaceRepos(bindings, registry);
}

/** The bound repo a person named, or a usage error that says which names there are. */
async function pickRepo(
  apiUrl: string,
  token: string,
  workspaceId: string,
  wanted: string,
  cwd: string = process.cwd()
): Promise<SpaceRepo> {
  const repos = await boundRepos(apiUrl, token, workspaceId);
  try {
    return findSpaceRepo(repos, wanted, cwd, repoOrigin);
  } catch (err) {
    throw new SpacesUsageError(err instanceof Error ? err.message : String(err));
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
  if (result.repos !== undefined) {
    if (result.repos.length === 0) return 'No repos in this Space. Move one in: harbor spaces move <repo> <space>';
    const names = result.repos.map((r) => printable(r.name));
    const width = Math.max(...names.map((n) => n.length));
    return result.repos
      .map((r, i) => `  ${names[i]!.padEnd(width)}  ${printable(r.path ?? r.originUrl)}`)
      .join('\n');
  }
  if (result.spaces.length === 0) return 'No Spaces yet. Make one: harbor spaces add <name>';
  const names = result.spaces.map((s) => printable(s.name));
  const width = Math.max(...names.map((n) => n.length));
  const lines = result.spaces.map(
    (s, i) => `  ${names[i]!.padEnd(width)}  ${plural(s.repos, 'repo').padEnd(8)}  ${plural(s.rules, 'rule')}`
  );
  return [...lines, '', 'Add:  harbor spaces add <name>   Rename:  harbor spaces rename <name> <new name>'].join('\n');
}
