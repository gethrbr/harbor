// Whether this machine is signed in to the Harbor app on this machine. The hooks
// have their own copy
// of the check (`hooks/_shared.mjs` `signedInToLocalApp`), as they import
// nothing of the CLI's.

import { readFileSync } from 'node:fs';

import { authFile } from './paths.js';

/** True when this machine has any sign-in, local or cloud. Read at call time, never throws. */
export function signedInAnywhere(): boolean {
  try {
    const auth = JSON.parse(readFileSync(authFile(), 'utf8')) as unknown;
    return auth !== null && typeof auth === 'object';
  } catch {
    return false;
  }
}

/**
 * True when `auth.json` says `edition: 'local'` (`harbor login --local`).
 * Read at call time and never throws. It only picks words: nothing is allowed
 * or trusted because of it.
 */
export function signedInToLocalApp(): boolean {
  try {
    const auth = JSON.parse(readFileSync(authFile(), 'utf8')) as { edition?: unknown } | null;
    return auth !== null && typeof auth === 'object' && auth.edition === 'local';
  } catch {
    return false;
  }
}
