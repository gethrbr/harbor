// Work outside a repo, in the words a person reads.
//
// A folder with no git remote (a scratch folder, a notebook, a training run) is off
// unless someone with manage rights sends such work to a Space. The setting lives on the server as a
// reserved repo binding (`OUTSIDE_REPOS_ORIGIN`), reaches this machine with the
// allowlist, and every command that talks about a folder with no remote says one of
// the same few things about it. They are here so `status`, `doctor`, `init`, `bind`
// and `on`/`off` cannot drift into five versions of one fact.
//
// The home folder itself is the one folder with no remote that stays off even when
// the setting is on (`isHomeFolder`): people start agents there for personal things.

import { printable } from './printable.js';
import type { Check } from './render.js';
import { outsideReposState, type SyncedConfig } from './state.js';


/**
 * What turns Harbor on in a folder that is not a repo. On the local app there is no
 * settings page for it, so the way is to make the folder a repo, which `harbor bind`
 * then takes even with no remote (`localRepoKey`).
 */
export const LOCAL_FOLDER_FIX = 'make it a git repo (git init, then a first commit), then harbor bind';

/** The fix for a folder with no remote when the workspace sends such work nowhere. */
export function outsideReposFix(): string {
  return LOCAL_FOLDER_FIX;
}

/** The line for a folder with no remote when the workspace sends such work nowhere. */
export function outsideReposOffLine(): string {
  return (
    "Harbor is off in folders that aren't a repo. To turn it on here, " +
    'make this folder a git repo with a first commit, then run `harbor bind`.'
  );
}

/**
 * `the "Research" Space`, or a description when the name never reached this machine.
 * Someone with manage rights named it, and the server synced it here, so it is printed clean.
 */
export function outsideReposSpace(name: string | undefined): string {
  const clean = printable(name ?? '');
  if (clean) return `the "${clean}" Space`;
  return 'the Space you chose for work outside a repo';
}

/** The home folder, with the workspace sending work outside a repo to a Space. */
export function homeFolderLine(name: string | undefined): string {
  return `Harbor stays off in your home folder; folders inside it go to ${outsideReposSpace(name)}.`;
}

/**
 * The report line for a folder with no git remote, in `status` and `doctor` alike:
 * on (and where its work goes), paused on this machine, or off for the workspace.
 * Off is a `warn` and never a failure: nothing on this machine is broken, and the
 * fix is in the workspace settings. In the home folder itself (`home`), on reads as the choice it
 * is, never as "work here goes to", and the way back from a pause is a folder inside
 * it, because `harbor on` there does not touch the pause.
 */
export function outsideReposCheck(label: string, config: SyncedConfig | null, home = false): Check {
  const state = outsideReposState(config);
  if (state === 'on') {
    return {
      label,
      state: 'ok',
      detail: home
        ? `your home folder: Harbor stays off here; folders inside it go to ${outsideReposSpace(config?.outsideReposSpace)}`
        : `not a repo: work here goes to ${outsideReposSpace(config?.outsideReposSpace)}`,
    };
  }
  if (state === 'paused') {
    return {
      label,
      state: 'paused',
      detail: 'not a repo: paused on this machine',
      fix: home ? 'harbor on (in a folder inside your home folder)' : 'harbor on',
    };
  }
  return {
    label,
    state: 'warn',
    detail: 'not a repo: Harbor is off here',
    fix: LOCAL_FOLDER_FIX,
  };
}
