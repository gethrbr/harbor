// Guard for `npm run km:dev-data` (development only).
//
// That script posts a made-up snapshot through the local sign-in, which
// replaces the scan the signed-in Harbor app holds. The sign-in is read from
// `HARBOR_HOME` (`~/.harbor` when unset), so the script may run only when
// `HARBOR_HOME` points at a scratch folder outside `~/.harbor`. Setting only
// `HARBOR_DATA_DIR` is not enough: the sign-in, and so the app it posts to,
// would still be the real one.

import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export type DevDataGuard = { readonly ok: true; readonly harborHome: string } | { readonly ok: false; readonly message: string };

const HOW_TO =
  'Run it on a scratch home instead: sign a scratch home in to a dev app, then run\n' +
  '  HARBOR_HOME=/tmp/harbor-dev npm run km:dev-data -w harborloop\n' +
  '(add "-- solo" for the Claude Code alone story).';

/** True when `path` is `root` or a folder inside it. */
function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Decide whether km:dev-data may run with this environment.
 *
 * `home` is a parameter so tests never depend on the real home folder.
 */
export function checkDevDataHome(env: NodeJS.ProcessEnv, home: string = homedir()): DevDataGuard {
  const realHarbor = resolve(join(home, '.harbor'));
  const raw = env['HARBOR_HOME']?.trim();
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      message: `km:dev-data stopped: HARBOR_HOME is not set, so it would use your own sign-in in ~/.harbor and replace the scan your Harbor app holds.\n${HOW_TO}`,
    };
  }
  const harborHome = resolve(raw);
  if (isInside(harborHome, realHarbor)) {
    return {
      ok: false,
      message: `km:dev-data stopped: HARBOR_HOME (${raw}) is your own ~/.harbor, so it would replace the scan your Harbor app holds.\n${HOW_TO}`,
    };
  }
  return { ok: true, harborHome };
}
