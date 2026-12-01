// `harbor off` / `harbor on`: pause and resume Harbor for a repo or the machine.
//
// A first-class verb so that leaving a throwaway session out of the graph is
// cheap; otherwise people uninstall the hooks, and recall goes too.
//
//   - The hook reads the paused state locally, before the network call, in
//     `state.ts` / `_shared.mjs` rather than here. A toggle that needs a
//     round-trip fails exactly when the network does.
//   - `status` and `doctor` render a paused repo as "paused, on purpose", never
//     as a red problem.

import { OUTSIDE_REPOS_ORIGIN, isHomeFolder, ownOrigin, repoOrigin } from '../origin.js';
import { LOCAL_FOLDER_FIX, outsideReposSpace } from '../outside-repos.js';
import { signedInAnywhere } from '../one-person.js';
import {
  readSyncedConfig,
  resolveArms,
  updateSyncedConfig,
  withGlobalPause,
  withReceipt,
  withRepoPause,
  type PauseMode,
  type SyncedConfig,
} from '../state.js';

export interface ToggleOptions {
  readonly cwd: string;
  /** `off --capture`: keep recall, record nothing. Ignored by `on`. */
  readonly captureOnly?: boolean;
  /**
   * `off --receipt` / `on --receipt`: flip only the user-facing receipt and
   * leave both arms as they are.
   *
   * A narrowing flag, like `--capture`: each one restricts what the bare verb
   * turns off. It also keeps a user who wants quiet from reaching for
   * `harbor off`, which would take recall with it.
   */
  readonly receiptOnly?: boolean;
  /** Machine-wide rather than this repo. */
  readonly global?: boolean;
}

export interface ToggleResult {
  /**
   * `outside`: a folder with no git remote, so every such folder on this machine.
   * `home`: the home folder itself, which stays off and is not toggled.
   */
  readonly scope: 'repo' | 'global' | 'receipt' | 'outside' | 'home';
  readonly originUrl: string | null;
  readonly recall: boolean;
  readonly capture: boolean;
  /** Whether the hooks show the receipt. Machine-wide. */
  readonly receipt: boolean;
  /**
   * `outside` only: whether the workspace sends work outside a repo to a Space, as
   * this machine last synced it. Off, the pause it just wrote has nothing to pause.
   */
  readonly workspaceOn?: boolean;
  /** `home` only: which verb was run, since neither changed anything. */
  readonly asked?: 'off' | 'on';
  /** `home` only: the Space work outside a repo goes to, when this machine knows its name. */
  readonly outsideReposSpace?: string;
}

/** The home folder itself, with no git remote of its own (`isHomeFolder`). */
function homeWithNoRemote(cwd: string): boolean {
  return isHomeFolder(cwd) && repoOrigin(cwd) === '';
}

/**
 * `off` / `on` in the home folder itself: Harbor stays off there whatever the
 * workspace chose, so neither verb writes anything. Pausing work outside a repo
 * from `~` would silently switch off every folder inside it, which nobody standing in
 * `~` asked for, and resuming it from there would turn on folders the person never
 * named.
 */
async function answerHome(asked: 'off' | 'on'): Promise<ToggleResult> {
  const config = await readSyncedConfig();
  return {
    scope: 'home',
    originUrl: null,
    recall: false,
    capture: false,
    receipt: config?.receipt ?? true,
    workspaceOn: config?.origins.includes(OUTSIDE_REPOS_ORIGIN) ?? false,
    asked,
    ...(config?.outsideReposSpace ? { outsideReposSpace: config.outsideReposSpace } : {}),
  };
}

/**
 * Pause or resume where the person is standing: this repo, or, in a folder with no git
 * remote, work outside a repo on this machine. The reserved key is paused like any
 * origin, so the hooks need nothing new to honour it (`repoArms`).
 *
 * In a folder with no remote there is no repo to pause, so this pauses work
 * outside a repo instead: a person told "Harbor is on in this folder, run
 * `harbor off` here" must be able to.
 */
async function applyRepo(
  cwd: string,
  pick: (current: SyncedConfig) => PauseMode | null
): Promise<ToggleResult> {
  // The key the hooks use here (`ownOrigin`): a repo with no remote that is not bound
  // yet runs as a folder outside a repo, so that is what pausing it pauses.
  const origin = ownOrigin(cwd, (await readSyncedConfig())?.origins ?? []);
  const key = origin === '' ? OUTSIDE_REPOS_ORIGIN : origin;
  const config = await updateSyncedConfig((current) => withRepoPause(current, key, pick(current)));
  return {
    scope: origin === '' ? 'outside' : 'repo',
    originUrl: key,
    ...resolveArms(config.pause, key),
    receipt: config.receipt,
    ...(origin === '' ? { workspaceOn: config.origins.includes(OUTSIDE_REPOS_ORIGIN) } : {}),
  };
}

/**
 * `off --receipt` / `on --receipt` - the display switch alone.
 *
 * Neither arm is touched, and the result still reports both. A command
 * that answered only about the thing it changed would let a user silence the
 * receipt and walk away unsure whether they had just silenced recall too, which
 * is the exact anxiety `--capture` exists to remove.
 */
async function applyReceipt(cwd: string, receipt: boolean): Promise<ToggleResult> {
  const config = await updateSyncedConfig((current) => withReceipt(current, receipt));
  // Resolve against this repo when there is one, so the two arms below are the
  // truth for where the user is standing. Outside a repo the machine-wide
  // setting is the honest answer, and an origin that can hold no entry is how
  // `applyGlobal` already asks for it.
  const origin = repoOrigin(cwd);
  return {
    scope: 'receipt',
    originUrl: origin === '' ? null : origin,
    ...resolveArms(config.pause, origin === '' ? ' no-repo' : origin),
    receipt: config.receipt,
  };
}

async function applyGlobal(mode: PauseMode | null): Promise<ToggleResult> {
  const config = await updateSyncedConfig((current) => withGlobalPause(current, mode));
  // Resolve against an origin that cannot have an entry, so the answer reflects
  // the machine-wide setting rather than whichever repo we happen to be in.
  const arms = resolveArms(config.pause, ' no-repo');
  return { scope: 'global', originUrl: null, ...arms, receipt: config.receipt };
}

export function runOff(opts: ToggleOptions): Promise<ToggleResult> {
  // Checked before `--capture` and before `--global`, because it is the only
  // flag here that changes WHICH setting the verb is about rather than how
  // wide it reaches.
  if (opts.receiptOnly) return applyReceipt(opts.cwd, false);
  const mode: PauseMode = opts.captureOnly ? 'capture' : 'off';
  if (opts.global) return applyGlobal(mode);
  if (homeWithNoRemote(opts.cwd)) return answerHome('off');
  return applyRepo(opts.cwd, () => mode);
}

/**
 * `on` un-pauses.
 *
 * `--global` clears the machine-wide setting and leaves repo entries alone -
 * those were typed deliberately, and a global command should not silently undo
 * them. A repo-level `on` clears its own entry when nothing else would keep it
 * paused, and writes an explicit `'on'` when the machine is globally paused,
 * because absence means "inherit" and inheriting is precisely what the user is
 * asking to stop doing.
 */
export async function runOn(opts: ToggleOptions): Promise<ToggleResult> {
  if (opts.receiptOnly) return applyReceipt(opts.cwd, true);
  if (opts.global) return applyGlobal(null);
  if (homeWithNoRemote(opts.cwd)) return answerHome('on');
  return applyRepo(opts.cwd, (current) => (current.pause.global === null ? null : 'on'));
}

/** What `harbor on --receipt` says it turned on. */
const RECEIPT_ON = 'This machine: the receipt is on. After each answer you see the rules your agent used, and each learning it saves.';

export function renderToggle(result: ToggleResult): string {
  // The receipt flip says what it did and then re-states both arms, so the user
  // can see at a glance that recall is untouched.
  if (result.scope === 'receipt') {
    const state = result.receipt
      ? RECEIPT_ON
      : 'This machine: the receipt is off. Rules still reach your agent, and its answers still end with harbor-applied.';
    return `${state}\n${renderArms(result)}`;
  }
  if (result.scope === 'outside') return renderOutside(result);
  if (result.scope === 'home') return renderHome(result);
  return renderArms(result);
}

function workspaceOff(): string {
  if (!signedInAnywhere()) return 'Harbor is not set up on this machine yet, so it sends your agent nothing anywhere. Run harbor local to set it up.';
  return `Harbor is off in folders outside a repo. To turn it on in one, ${LOCAL_FOLDER_FIX}.`;
}

/** A folder with no git remote: the toggle reaches every such folder on this machine. */
function renderOutside(result: ToggleResult): string {
  if (!result.recall) {
    return 'Harbor is off in folders outside a repo on this machine. Run `harbor on` in one of them to turn it back on.';
  }
  if (!result.capture) {
    const line = 'Folders outside a repo on this machine: recall on, recording off.';
    return result.workspaceOn ? line : `${line}\n${workspaceOff()}`;
  }
  return result.workspaceOn ? 'Harbor is on again in folders outside a repo on this machine.' : workspaceOff();
}

/** The home folder itself: off whatever was asked, and where to go instead. */
function renderHome(result: ToggleResult): string {
  if (result.asked === 'off') return 'Harbor is already off in your home folder.';
  if (!result.workspaceOn) return workspaceOff();
  return (
    'Harbor stays off in your home folder. Start your agent in a folder inside it to use ' +
    `${outsideReposSpace(result.outsideReposSpace)}.`
  );
}

function renderArms(result: ToggleResult): string {
  const where =
    result.scope === 'repo' ? `This repo (${result.originUrl})` : 'This machine';
  if (result.recall && result.capture) return `${where}: recall on, recording on.`;
  if (result.recall) return `${where}: recall on, recording off.`;
  return `${where}: paused. No context in, nothing recorded.`;
}
