// `harbor bind`: turn Harbor on in this repo, in a Space, and refresh the local allowlist.
// Then, as `init` does, offer the repo's committed CLAUDE.md and AGENTS.md to
// review once (`rules-send.ts`).
//
// The allowlist rewrite is not a side effect, it is half the point. Binding a
// repo in the web app does not touch this machine's allowlist, so the terminal
// would never learn: no allowlist entry, no egress, silence. A CLI that binds
// and then rewrites the file closes that loop.

import { basename } from 'node:path';

import {
  createSpace,
  createRepoBinding,
  listSpaces,
  listRepoBindings,
  updateRepoBinding,
  type Space,
  type RepoBinding,
} from '../api.js';
import { authFileDamaged, readAuth } from '../auth/store.js';
import { authFile, displayPath } from '../paths.js';
import { installProjectOrigin } from '../providers/claude.js';
import type { Endpoints } from '../endpoints.js';
import {
  OUTSIDE_REPOS_ORIGIN,
  displayOrigin,
  gitRoot,
  isHomeFolder,
  isLocalRepoKey,
  repoOrigin,
} from '../origin.js';
import { homeFolderLine, outsideReposOffLine, outsideReposSpace } from '../outside-repos.js';
import { printable } from '../printable.js';
import { noteCheckout } from '../repos.js';
import {
  askToSendRules,
  rulesLine,
  sendRepoRules,
  shouldSendRepoRules,
  type RulesImportSummary,
} from '../rules-send.js';
import { pickSpace, type SpacePromptIo } from '../space-choice.js';
import {
  allowlistFromBindings,
  readSyncedConfig,
  updateSyncedConfig,
  type SyncedConfig,
} from '../state.js';
import { CLOUD_SETUP_HINT } from '../edition-words.js';

/** No sign-in at all: on a new machine that means Harbor is not set up, and local comes first. */
export class NotSignedInError extends Error {
  constructor() {
    super(
      authFileDamaged()
        ? `Harbor's sign-in file (${displayPath(authFile())}) is damaged, so this machine reads as signed out. ` +
            `Run harbor local to sign in again and write a new one${CLOUD_SETUP_HINT}.`
        : `Harbor is not set up on this machine yet. Run harbor local to set it up${CLOUD_SETUP_HINT}.`
    );
    this.name = 'NotSignedInError';
  }
}


export class NotARepoError extends Error {
  /** `note` is a second line, on what happens in such a folder instead (`outsideReposNote`). */
  constructor(cwd: string, note?: string) {
    // A repo with no remote binds on its first commit (`localRepoKey`), so the one
    // repo that cannot is one with no commit yet, and its way out is a commit.
    super(
      gitRoot(cwd) !== null
        ? `${cwd} is a git repo with no commit yet, so there is nothing to bind. ` +
            'Make a first commit, then run `harbor bind` again.'
        : `${cwd} is not a git repo, so there is nothing to bind.` + (note ? `\n${note}` : '')
    );
    this.name = 'NotARepoError';
  }
}

/**
 * What a folder with no git remote does instead of binding, for the line under
 * {@link NotARepoError}: its work goes to the Space chosen for work outside a
 * repo, or, when the workspace chose none, who can turn that on and where. `undefined`
 * on a machine that has not synced, which knows neither. The home folder itself
 * stays off either way (`isHomeFolder`), so there it names the folders inside it.
 */
export function outsideReposNote(config: SyncedConfig | null, cwd: string): string | undefined {
  if (config === null) return undefined;
  if (!config.origins.includes(OUTSIDE_REPOS_ORIGIN)) return outsideReposOffLine();
  if (isHomeFolder(cwd)) return homeFolderLine(config.outsideReposSpace);
  const whose = 'your';
  return `Work in this folder goes to ${outsideReposSpace(config.outsideReposSpace)}, ${whose} choice for work outside a repo.`;
}

/** The folder name of the repo holding `cwd`, for a repo with no remote. */
function localRepoName(cwd: string): string {
  return basename(gitRoot(cwd) ?? cwd);
}


/**
 * Several Spaces, no `--space`, and nobody to ask (no terminal, or `--json`).
 *
 * Moving a bound repo needs `repo.bind` (owners, people with manage rights, curators), so binding
 * without a Space and printing the `--space` line would leave a person stuck.
 * Creating a binding is open to people, so the repo stays off until its Space
 * is named.
 */
export class SpaceNeededError extends Error {
  constructor(originUrl: string, spaces: readonly string[], command: string) {
    super(
      `Harbor was not turned on in ${originUrl}: this workspace has ${spaces.length} Spaces, ` +
        'and there was no terminal to ask which one this repo belongs to.\n' +
        `Your Spaces: ${spaces.map((name) => `"${name}"`).join(', ')}.\n` +
        `Run it again with the right one: ${command} bind --space "<Space>"`
    );
    this.name = 'SpaceNeededError';
  }
}

export interface BindOptions {
  readonly cwd: string;
  readonly endpoints: Endpoints;
  /**
   * Space name or id. On a repo nobody bound yet it picks the Space; on a bound
   * repo in another Space it MOVES it there. Omitted on a new binding: the only
   * Space when there is one, a question when there are several.
   */
  readonly space?: string;
  /**
   * Whether the Space question may be asked. Read from this terminal unless
   * given; `--json` and a piped stdin never ask.
   */
  readonly interactive?: boolean;
  /** Where the Space question is asked. A parameter only so a test can type into it. */
  readonly io?: SpacePromptIo;
  /**
   * How this CLI was started, for the command a message tells someone to run:
   * `npx harborloop` from an npx cache, where there may be no `harbor`.
   */
  readonly command?: string;
  /**
   * The repo's committed rules files, as `init` takes it: `true`
   * (`--import-rules`) sends without asking, `false` (`--no-import-rules`)
   * neither asks nor sends, absent asks when {@link interactive} and sends
   * nothing otherwise.
   */
  readonly importRules?: boolean;
  /** Asks whether to send these files. A parameter only so a test can answer it. */
  readonly confirmRulesImport?: (files: readonly string[]) => Promise<boolean | null>;
}

export interface BindResult {
  readonly originUrl: string;
  readonly spaceName: string | null;
  readonly alreadyBound: boolean;
  /**
   * Set when this run moved an already bound repo to another Space: the Space it
   * left, `null` when it had none. `null` when nothing moved.
   */
  readonly movedFrom: { readonly spaceName: string | null } | null;
  /**
   * The Spaces to choose from when this repo was left in none because there are
   * several and nobody could be asked. Empty otherwise.
   */
  readonly spaceChoices: readonly string[];
  readonly originCount: number;
  /** What happened to the repo's rules files; `null` when there was nothing to send. */
  readonly rulesImport: RulesImportSummary | null;
}

export async function runBind(opts: BindOptions): Promise<BindResult> {
  const auth = await readAuth();
  if (!auth) throw new NotSignedInError();

  const origin = repoOrigin(opts.cwd);
  if (origin === '') {
    throw new NotARepoError(opts.cwd, outsideReposNote(await readSyncedConfig(), opts.cwd));
  }

  const existing = await listRepoBindings(
    opts.endpoints.apiUrl,
    auth.runnerToken,
    auth.workspaceId
  );
  const already = existing.find((b) => b.originUrl === origin) ?? null;

  const interactive = opts.interactive ?? process.stdin.isTTY === true;
  const makeSpace = (name: string): Promise<Space> =>
    createSpace(opts.endpoints.apiUrl, auth.runnerToken, auth.workspaceId, name);
  /**
   * A bound repo is left alone unless a Space was named, and then it moves.
   * On a terminal the Space question is asked again, Enter keeping it where it
   * is, so running `bind` in a bound repo is how a person moves it or gives it
   * a Space of its own.
   */
  let binding: RepoBinding;
  let movedFrom: BindResult['movedFrom'] = null;
  let spaceChoices: readonly string[] = [];
  if (already !== null) {
    binding = already;
    if (opts.space) {
      const target = await findSpace(opts, auth.runnerToken, auth.workspaceId, opts.space);
      if (target.id !== already.spaceId) {
        binding = await moveBinding(opts, auth.runnerToken, auth.workspaceId, already, target);
        movedFrom = { spaceName: already.spaceName };
      }
    } else if (interactive) {
      const spaces = await listSpaces(opts.endpoints.apiUrl, auth.runnerToken, auth.workspaceId);
      const current = spaces.find((p) => p.id === already.spaceId) ?? null;
      // In a Space this person cannot see: theirs is not the question to ask.
      if (already.spaceId === null || current !== null) {
        const target = await pickSpace(spaces, true, opts.io, makeSpace, current);
        if (target !== null && target.id !== already.spaceId) {
          binding = await moveBinding(opts, auth.runnerToken, auth.workspaceId, already, target);
          movedFrom = { spaceName: already.spaceName };
        }
      }
    }
  } else {
    let space: Space | null;
    if (opts.space) {
      space = await findSpace(opts, auth.runnerToken, auth.workspaceId, opts.space);
    } else {
      // The same question `init` asks, a new Space among its answers.
      const spaces = await listSpaces(
        opts.endpoints.apiUrl,
        auth.runnerToken,
        auth.workspaceId
      );
      space = await pickSpace(spaces, interactive, opts.io, makeSpace);
      if (space === null && spaces.length > 1) {
        spaceChoices = spaces.map((p) => p.name);
        if (!interactive) {
          throw new SpaceNeededError(origin, spaceChoices, opts.command ?? 'harbor');
        }
      }
    }
    const created = await createRepoBinding(
      opts.endpoints.apiUrl,
      auth.runnerToken,
      auth.workspaceId,
      {
        originUrl: origin,
        // A repo with no remote has no name in its key (a sha), so the app shows the
        // folder's name instead. Only the name: the path stays on this machine.
        ...(isLocalRepoKey(origin) ? { displayName: localRepoName(opts.cwd) } : {}),
        ...(space ? { spaceId: space.id } : {}),
      }
    );
    binding = { ...created, spaceName: created.spaceName ?? space?.name ?? null };
  }

  // Re-read rather than append: the authoritative list is the server's, and a
  // locally-appended origin that the server rejected would be an allowlist entry
  // for a binding that does not exist.
  const refreshed = await listRepoBindings(
    opts.endpoints.apiUrl,
    auth.runnerToken,
    auth.workspaceId
  );
  const config = await updateSyncedConfig((current) => ({
    ...current,
    apiBase: opts.endpoints.apiUrl,
    ...allowlistFromBindings(refreshed),
  }));

  /**
   * Remember where this repository is, not only that it exists. The allowlist
   * above holds origins, and work on disk needs a path.
   *
   * `gitRoot`, not `cwd`: `repoOrigin` answers from any subdirectory, and a
   * subfolder must not be registered as the checkout.
   *
   * Never fails the bind - see `noteCheckout`.
   */
  const root = gitRoot(opts.cwd);
  if (root !== null) await noteCheckout(origin, root);

  /**
   * Binding is the moment "this local checkout is that Space" becomes true.
   * Writing this repo's own project entry tells the MCP server which repo a
   * capture came from, so it need not guess from recent activity.
   *
   * Never fails the bind, for `noteCheckout`'s reason: the binding is already
   * written server-side. A machine with no Claude install simply no-ops.
   */
  if (root !== null) {
    try {
      await installProjectOrigin({ repoPath: root, originUrl: origin });
    } catch {
      // Best effort. `harbor doctor` is where a missing entry surfaces.
    }
  }

  // Last, as in `init`: the slowest step, and it never fails the bind.
  const canAsk = opts.interactive ?? process.stdin.isTTY === true;
  const rulesImport =
    !shouldSendRepoRules(opts.importRules, auth.edition) || root === null
      ? null
      : await sendRepoRules({
          endpoints: opts.endpoints,
          runnerToken: auth.runnerToken,
          workspaceId: auth.workspaceId,
          binding,
          repoRoot: root,
          importRules: opts.importRules,
          confirm:
            opts.confirmRulesImport ??
            (async (files) => (canAsk ? askToSendRules(files, opts.io) : null)),
        });

  return {
    originUrl: origin,
    spaceName: binding.spaceName,
    alreadyBound: already !== null,
    movedFrom,
    rulesImport,
    spaceChoices,
    // Repos only: the reserved key for work outside a repo is on the allowlist too.
    originCount: config.origins.filter((o) => o !== OUTSIDE_REPOS_ORIGIN).length,
  };
}

/** The Space named by `--space`, by id or by name. */
async function findSpace(
  opts: BindOptions,
  runnerToken: string,
  workspaceId: string,
  wanted: string
): Promise<Space> {
  const spaces = await listSpaces(opts.endpoints.apiUrl, runnerToken, workspaceId);
  const match =
    spaces.find((p) => p.id === wanted) ??
    spaces.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
  if (!match) {
    throw new Error(
      `No Space named "${wanted}". Your Spaces: ${
        spaces.map((p) => p.name).join(', ') || '(none)'
      }`
    );
  }
  return match;
}

/** Move a bound repo to `target`. A refusal never reads as a move: the error says the repo stayed. */
async function moveBinding(
  opts: BindOptions,
  runnerToken: string,
  workspaceId: string,
  binding: RepoBinding,
  target: Space
): Promise<RepoBinding> {
  try {
    const moved = await updateRepoBinding(
      opts.endpoints.apiUrl,
      runnerToken,
      workspaceId,
      binding.id,
      { spaceId: target.id }
    );
    return { ...moved, spaceName: moved.spaceName ?? target.name };
  } catch (err) {
    throw err;
  }
}

/**
 * What `harbor bind` did, in the words the app and `init` use. `command` is how
 * this CLI was started (`npx harborloop` from an npx cache), for the line that
 * names a command.
 */
export function renderBind(result: BindResult, command = 'harbor'): string {
  const repo = displayOrigin(result.originUrl);
  // Every Space name here was typed by a person, off the server, so it is printed clean.
  const space = result.spaceName === null ? null : `Space "${printable(result.spaceName)}"`;
  const lines: string[] = [];
  if (result.movedFrom !== null) {
    const from =
      result.movedFrom.spaceName === null
        ? 'no Space'
        : `Space "${printable(result.movedFrom.spaceName)}"`;
    lines.push(`Moved ${repo} to ${space ?? 'no Space'} (it was in ${from}).`);
  } else if (result.alreadyBound) {
    lines.push(`Harbor is already on in ${repo}${space ? `, ${space}` : ', in no Space'}.`);
  } else {
    lines.push(`Harbor is on in ${repo}${space ? `, ${space}` : ', in no Space yet'}.`);
  }
  if (space === null) {
    // A repo in no Space is on, but what its sessions learn waits in Review:
    // a capture has no Space to go live in. Said here because it is the one
    // consequence a person would never guess from "on".
    lines.push(
      'What its sessions learn waits in Review until it has a Space.',
      result.spaceChoices.length > 0
        ? `Your Spaces: ${result.spaceChoices.map(printable).join(', ')}. Pick one with \`harbor bind --space <Space>\`.`
        : 'Pick one with `harbor bind --space <Space>`, or make one under Get started in the app.'
    );
  }
  lines.push(
    `${result.originCount} repo${result.originCount === 1 ? '' : 's'} in this workspace ${
      result.originCount === 1 ? 'has' : 'have'
    } Harbor on.`
  );
  if (result.rulesImport !== null) {
    lines.push(`Rules: ${rulesLine(result.rulesImport, `${command} bind`)}`);
  }
  return lines.join('\n');
}
