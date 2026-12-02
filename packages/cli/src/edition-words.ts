// The open-source copy's `edition-words.ts` (`localSources` in `oss/core.config.json`):
// this CLI sets up the Harbor app on this machine, so there is no cloud to point at.

/** Where a machine not set up yet can also go, after `harbor local`. */
export const CLOUD_SETUP_HINT = '';

/** After `--server` named a host elsewhere: the way to that host's cloud. */
export const CLOUD_SERVER_HINT = '';

/** `doctor`'s fix when the server refused recall (a 402, which the app on this machine never sends). */
export const RECALL_REFUSED_FIX = 'restart the Harbor app on this machine: harbor local';

/** The last lines of `harbor uninstall`: what it left alone. */
export const UNINSTALL_CLOSING: readonly string[] = [
  'The Harbor app and what it knows are untouched: this only took Harbor out of',
  'your agents on this machine. `harbor local` sets it up again.',
];

/**
 * Above the credentials the app did not cancel because it was not running. They
 * work only with the app on this machine, so "a copy kept elsewhere" is not the risk.
 */
export const UNREACHED_HEAD: readonly string[] = [
  '⚠ The Harbor app was not running, so it did not cancel these. They work only with',
  '  the app on this machine, until they expire. Deleting the app with your rules',
  '  (harbor local stop, then remove ~/.harbor) cancels them now:',
];

/** After "`harbor logout` or `harbor uninstall` ... does that": the other ways a credential is revoked. */
export const OTHER_REVOKES = '.';

/** The app on this machine with no workspace: it makes one the first time it is opened. */
export function noWorkspaceLines(webUrl: string | null): readonly string[] {
  return [
    'The Harbor app on this machine has no workspace yet.',
    `  Open it once and it makes one${webUrl === null ? '.' : `: ${webUrl}`}`,
  ];
}
