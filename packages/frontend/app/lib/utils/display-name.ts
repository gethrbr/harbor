/**
 * The name to SHOW for a person when we do not have one.
 *
 * Why this exists. `User.name` is `null` for anyone who signed up with an
 * address and a password and never handed the identity provider a first/last
 * name, which is the normal case, not an edge case. The paths that write the
 * column are careful about it (a sign-in webhook writes
 * `` `${first} ${last}`.trim() || null ``), so the null is honest: nobody has ever told us this person's name.
 *
 * Every surface then spelled its own `name ?? email` fallback, and the result
 * was that the raw address was rendered *as the name* the people row printed
 * `dana@example.com` on the name line with `dana@example.com` underneath it as
 * the email, and the rule drawer's Owner picker read the same.
 *
 * Derived at render, never written to `User.name`. Persisting "Dana"
 * would be indistinguishable from a name the person actually gave us, and it
 * would outlive the guess: `handleUserUpdated` keeps `existingUser.name`
 * whenever the identity provider has no first/last, so a stored guess is never corrected by the
 * real thing arriving later. The column stays null and the guess stays here,
 * next to the email it was guessed from.
 */

/** `+tag` suffixes address the same mailbox and are never part of a name. */
const SUBADDRESS = /\+.*$/;

/** The separators people put between a first and last name in a local part. */
const NAME_SEPARATORS = /[._-]+/;

/**
 * A best-effort human name from an email address - `jane.doe+ci@acme.com`
 * becomes `Jane Doe`, `dana@example.com` becomes `Dana`.
 *
 * Returns the address unchanged when the local part carries no letters
 * (`1234@…`, `+ci@…`). A capitalised number is not a name, and showing the
 * address is the more honest answer than showing nothing.
 */
export function nameFromEmail(email: string): string {
  const localPart = email.split("@")[0]?.replace(SUBADDRESS, "") ?? "";

  const words = localPart
    .split(NAME_SEPARATORS)
    .filter((word) => /\p{L}/u.test(word))
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));

  return words.length > 0 ? words.join(" ") : email;
}

/**
 * A bare email address and nothing else - `dana@example.com`, not
 * `Dana <dana@example.com>` and not `O'Brien`.
 *
 * Guards the case this helper cannot see from here: a `User.name` that
 * already HOLDS an address. No write path in the backend puts one there today
 * (`createUser` stores `user.name || null`, both sign-in webhook paths store
 * `` `${first} ${last}`.trim() || null ``) - but `displayName` prefers a stored
 * name, so if one ever arrives, or a person types their address into the name
 * field, the fallback below is silently skipped and the bug returns intact.
 * Cheaper to be right about both than to depend on a column staying null.
 */
function looksLikeEmail(value: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

interface NameableUser {
  name?: string | null;
  email?: string | null;
}

/**
 * The one answer to "what do we call this person on screen".
 *
 * Prefers the name we were given, falls back to one derived from their address,
 * and only then to `fallback` - used where neither is known (an unresolved
 * owner, a person row the identity provider has not enriched yet).
 */
export function displayName(
  user: NameableUser | null | undefined,
  fallback = "Unknown",
): string {
  const given = user?.name?.trim();
  if (given && !looksLikeEmail(given)) return given;

  // `given` surviving to here is an address sitting in the name column. Derive
  // from it exactly as from the email, so such a row is not stuck rendering the
  // very thing this helper exists to stop rendering.
  const address = user?.email?.trim() || given;
  return address ? nameFromEmail(address) : fallback;
}
