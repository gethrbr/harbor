/**
 * The name to SHOW for a person when we do not have one.
 *
 * `User.name` is legitimately null, so the null is honest. What was not
 * honest was the `name || email` fallback each caller spelled for itself,
 * which printed the raw address *as the person's name*.
 *
 * Derived at render, never written to `User.name`. Persisting "Dana"
 * would be indistinguishable from a name the person actually gave us, so the
 * guess would outlive the guessing and never be corrected by the real thing
 * arriving later.
 *
 * **This is a deliberate second copy of
 * `packages/frontend/app/lib/utils/display-name.ts`**, and the copy is bounded
 * on purpose. There is no package the backend and the frontend share, so the
 * alternative to duplicating ~30 lines is shipping a display concern nobody can
 * test on the side that renders it. The bound: this file serves only the paths
 * that compose a sentence server-side with no client in the loop. Anything
 * that ships a label TO the browser
 * sends `{ name, email }` and lets the frontend copy decide, so the two copies
 * cannot disagree about a string a user sees twice.
 */

/** A bare email address and nothing else: not `Dana <d@a.com>`, not `O'Brien`. */
function looksLikeEmail(value: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

/** `+tag` suffixes address the same mailbox and are never part of a name. */
const SUBADDRESS = /\+.*$/;

/** The separators people put between a first and last name in a local part. */
const NAME_SEPARATORS = /[._-]+/;

/**
 * A best-effort human name from an email address - `jane.doe+ci@acme.com`
 * becomes `Jane Doe`, `dana@example.com` becomes `Dana`.
 *
 * Returns the address unchanged when the local part carries no letters
 * (`1234@…`): a capitalised number is not a name, and the address is the more
 * honest answer than nothing.
 */
export function nameFromEmail(email: string): string {
  const localPart = email.split('@')[0]?.replace(SUBADDRESS, '') ?? '';

  const words = localPart
    .split(NAME_SEPARATORS)
    .filter((word) => /\p{L}/u.test(word))
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));

  return words.length > 0 ? words.join(' ') : email;
}

interface NameableUser {
  name?: string | null;
  email?: string | null;
}

/**
 * The one answer to "what do we call this person" on a server-composed line.
 *
 * Prefers the name we were given, falls back to one derived from their address,
 * and only then to `fallback`. A stored name that IS an address is treated as
 * no name - no write path puts one there today, but this helper prefers a
 * stored name, so a single such row would silently reinstate the bug.
 */
export function displayName(
  user: NameableUser | null | undefined,
  fallback = 'Unknown'
): string {
  const given = user?.name?.trim();
  if (given && !looksLikeEmail(given)) return given;

  const address = user?.email?.trim() || given;
  return address ? nameFromEmail(address) : fallback;
}
