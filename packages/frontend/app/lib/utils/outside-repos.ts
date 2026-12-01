/**
 * Work outside a repo: agent sessions in
 * a folder that isn't a git repo with a remote (a scratch folder, a notebook, a
 * training run), sent to one Space someone with manage rights picks, or Off.
 *
 * The setting is stored as one reserved repo binding, whose origin is the
 * key below. The CLI's hooks use the same key as the session's origin in such a
 * folder, so it reaches the screen anywhere a repo origin does: the Repos page,
 * the repo detail title, agent session rows, guardrail sources. This is the one
 * place the app recognises it, so none of them prints
 * `outside-repos.harbor.invalid` as if it were a repo.
 *
 * `.invalid` is a reserved TLD (RFC 2606): no real remote can produce it.
 */

/** The reserved key, as the backend stores it (`OUTSIDE_REPOS_ORIGIN`). */
export const OUTSIDE_REPOS_ORIGIN = "https://outside-repos.harbor.invalid";

/** What people read wherever a repo name would go. */
export const OUTSIDE_REPOS_LABEL = "Folders outside a repo";

/** The one place the setting is changed: Settings › Spaces, at its section. */
export const OUTSIDE_REPOS_SETTINGS_PATH =
  "/settings/workspace/spaces#outside-repos";

const OUTSIDE_REPOS_HOST = new URL(OUTSIDE_REPOS_ORIGIN).host;

/**
 * Whether an origin is the reserved key. Matched on the host, so the forms an
 * origin reaches the screen in (with or without the scheme, a trailing slash)
 * all count.
 */
export function isOutsideReposOrigin(
  origin: string | null | undefined,
): boolean {
  if (!origin) return false;
  const host = origin
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/\/+$/, "");
  return host === OUTSIDE_REPOS_HOST;
}
