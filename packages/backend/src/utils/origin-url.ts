/**
 * Canonicalize a git remote origin into a stable scope key for `RepoBinding`.
 *
 * Runs on both binding write and read, so the output must be identical for the
 * same repo regardless of remote form (scp `user@host:org/repo`, `ssh://...`,
 * `https://...`, or a bare `org/repo`) or case. It never throws: a schemeless
 * or otherwise unparseable remote returns a best-effort lowercased string, so
 * the resolver degrades to workspace-only.
 */
export function normalizeOriginUrl(raw: string): string {
  let url = (raw ?? '').trim();
  if (url === '') return '';

  // scp-like SSH shorthand: `user@host:org/repo` (any user, not just `git@`).
  const scpMatch = url.match(/^[^@/]+@([^:/]+):(.+)$/);
  if (scpMatch) {
    url = `https://${scpMatch[1]}/${scpMatch[2]}`;
  } else if (/^ssh:\/\//i.test(url)) {
    // ssh://[user@]host[:port]/org/repo - reuse https parsing; userinfo is
    // stripped below.
    url = url.replace(/^ssh:\/\//i, 'https://');
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    // Schemeless: `host/org/repo` or a bare `org/repo`. `new URL` would throw,
    // so give it a scheme; a bare `org/repo` becomes host `org` + path `/repo`
    // not a real host, but stable + symmetric, which is all a key needs.
    url = `https://${url}`;
  }

  url = url.replace(/\.git$/i, '');

  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    // The port is dropped. Self-hosted GitLab and Gitea hand out
    // `ssh://git@host:2222/group/app`, so keeping it would give the same repo
    // two keys (SSH and HTTPS). A remote is identified by host and path.
    parsed.port = '';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    // The trailing slash comes off before the `.git`. The pre-parse strip above
    // is anchored at end of string, so `https://github.com/org/app.git/` would
    // keep its `.git`. The pre-parse strip stays for the unparseable branch.
    parsed.pathname = stripTrailingSlashes(
      parsed.pathname.toLowerCase()
    ).replace(/\.git$/, '');
    return parsed.toString().replace(/\/$/, '');
  } catch {
    // Truly unparseable - a lowercased best-effort key. Never throw: the scope
    // ladder treats a non-resolving key as workspace-only.
    // The same two rules in the same order, so the two branches cannot drift.
    return stripTrailingSlashes(url.toLowerCase()).replace(/\.git$/, '');
  }
}

/**
 * `text` without its trailing slashes. A loop, not `/\/+$/`: that regex is
 * tried at every slash of a long run that does not end the string, which is
 * quadratic in the run on an origin the caller sent.
 */
function stripTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end -= 1;
  return text.slice(0, end);
}

/** The transports git itself fetches over. */
const GIT_REMOTE_SCHEMES = new Set([
  'https',
  'http',
  'ssh',
  'git',
  'git+ssh',
  'ssh+git',
  'file',
]);

/**
 * True when `raw` is an address git would fetch from: scp-style
 * `user@host:path`, no scheme at all (`host/org/repo`, a local path), or one of
 * git's own transports.
 *
 * The stored origin is every viewer's "Open repo" link and anyone in the workspace may bind
 * a repo, so a value like `javascript://%0aalert(document.domain)` must never
 * be stored. The frontend also refuses non-http(s) links; this keeps such a
 * value out of the table in the first place.
 */
export function hasGitRemoteScheme(raw: string): boolean {
  const url = (raw ?? '').trim();
  // The scp branch of `normalizeOriginUrl`, which rewrites it to https.
  if (/^[^@/]+@[^:/]+:.+$/.test(url)) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1];
  return scheme === undefined || GIT_REMOTE_SCHEMES.has(scheme.toLowerCase());
}

export function extractDisplayName(normalizedUrl: string): string {
  try {
    const parsed = new URL(normalizedUrl);
    return parsed.pathname.replace(/^\//, '');
  } catch {
    return normalizedUrl;
  }
}

/**
 * The reserved key for "work outside a repo".
 *
 * A workspace that sends agent sessions in folders with no git remote to a
 * Space stores that choice as one `RepoBinding` with this origin. The CLI's
 * hooks use it as the session's origin in such a folder, so the gate, scope
 * ladder, capture scope and guardrails need no rung of their own.
 *
 * `.invalid` is a reserved TLD (RFC 2606), so no real remote can produce this
 * key. The row exists only while it points at a Space, and only
 * `outside-repos.controller.ts` writes it.
 */
export const OUTSIDE_REPOS_ORIGIN = 'https://outside-repos.harbor.invalid';

/** What people read for the reserved row, wherever a repo name would go. */
export const OUTSIDE_REPOS_DISPLAY_NAME = 'Folders outside a repo';

export function isOutsideReposOrigin(
  originUrl: string | null | undefined
): boolean {
  return originUrl === OUTSIDE_REPOS_ORIGIN;
}

/**
 * The `where` fragment for reads that mean "the workspace's REPOS": counts,
 * Get started's second-repo step, a Space's reach, the scope ladder's
 * single-Space guess. The reserved row is a setting, not a repo.
 */
export const REAL_REPO_BINDINGS = {
  originUrl: { not: OUTSIDE_REPOS_ORIGIN },
} as const;
