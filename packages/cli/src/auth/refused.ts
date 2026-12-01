// What to tell a person when Harbor refuses this machine's credential.
//
// The token's own `exp`, read here and never sent anywhere, tells an expired
// sign-in from a revoked one, and those are different stories for the person.

import { authFile } from '../paths.js';
import { relativeTime } from '../render.js';
import { jwtExpiry, readAuth } from './store.js';
import { OTHER_REVOKES } from '../edition-words.js';

/**
 * Why `subject` was refused, read from its own `exp`: it ran out, or it was
 * revoked while it still had days left.
 */
export function whyRefused(subject: string, token: string, now: Date = new Date()): string {
  const expiry = jwtExpiry(token);
  if (expiry !== null && expiry.getTime() <= now.getTime()) {
    return `${subject} expired ${relativeTime(expiry, now)}.`;
  }
  const left = expiry === null ? '' : ` (it expires ${relativeTime(expiry, now)})`;
  return (
    `${subject} has not expired${left}, so Harbor revoked it. ` +
    '`harbor logout` or `harbor uninstall` run anywhere with this credential does that' +
    OTHER_REVOKES
  );
}

/**
 * The 401s whose cause the server knows for certain, by the `code` it sends:
 * this machine's sign-in was renewed again after its renewal had been used, so Harbor ended it. For
 * these the server's own sentence is the true one, and the guess `whyRefused` makes
 * from the token's `exp` is not needed.
 */
const STATED_CODES = new Set([
  'runner_refresh_reused',
]);

/**
 * The server's sentence for a 401, or null when it named no cause this CLI knows.
 * `message` is the `ApiError`'s, already cleaned for the terminal by `apiRequest`.
 */
export function statedReason(body: unknown, message: string): string | null {
  if (!body || typeof body !== 'object') return null;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' && STATED_CODES.has(code) && message !== ''
    ? message
    : null;
}


/**
 * The whole message for a 401: which credential was refused, why, and the way out.
 */
export async function refusedCredentialMessage(
  _env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
  stated: string | null = null
): Promise<string> {
  const saved = (await readAuth().catch(() => null))?.runnerToken ?? '';

  if (stated !== null) {
    return [
      "Harbor refused this machine's sign-in (HTTP 401).",
      stated,
    ].join('\n');
  }

  return [
    "Harbor refused this machine's sign-in (HTTP 401).",
    ...(saved === '' ? [] : [whyRefused(`The sign-in saved in ${authFile()}`, saved, now)]),
    'Run `harbor login` to sign in again.',
  ].join('\n');
}
