// Git remote → the one key the backend, the hooks and the CLI all agree on.
//
// KEEP IN SYNC with `packages/backend/src/utils/origin-url.ts` (write side: what
// `RepoBinding.originUrl` stores) and the hooks' `_shared.mjs` (read side: the
// engagement gate). Drift here is not a crash: it is a repo that silently
// fails to match its own binding, which is the quietest bug in the system.
// `src/__tests__/origin-parity.test.ts` pins this file against the hook's copy
// character-for-character.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/**
 * Normalise any git remote form to a comparable https URL.
 *
 * Handles the five shapes a real `git remote get-url origin` produces: scp-ish
 * (`git@host:org/repo.git`), `ssh://`, bare `org/repo`, `https://` with
 * credentials, and a trailing `.git`. Never throws - an unparseable remote
 * degrades to a lowercased string, which simply fails to match the allowlist.
 */
export function normalizeOriginUrl(raw: string | null | undefined): string {
  let url = (raw ?? '').trim();
  if (url === '') return '';

  const scpMatch = url.match(/^[^@/]+@([^:/]+):(.+)$/);
  if (scpMatch) {
    url = `https://${scpMatch[1]}/${scpMatch[2]}`;
  } else if (/^ssh:\/\//i.test(url)) {
    url = url.replace(/^ssh:\/\//i, 'https://');
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    url = `https://${url}`;
  }

  url = url.replace(/\.git$/i, '');

  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    // The port is dropped: a self-hosted remote such as
    // `ssh://git@host:2222/group/app` must key the same as its HTTPS form. A
    // repo is identified by host and path, not by how you reach it.
    parsed.port = '';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    // The trailing slash comes off before the `.git`. The pre-parse strip above
    // only matches at the end of the string, so `app.git/` would keep its `.git`
    // and become a second key for the same repo.
    parsed.pathname = parsed.pathname
      .toLowerCase()
      .replace(/\/+$/, '')
      .replace(/\.git$/, '');
    return parsed.toString().replace(/\/$/, '');
  } catch {
    // The same two rules in the same order, so the two branches cannot drift.
    return url
      .toLowerCase()
      .replace(/\/+$/, '')
      .replace(/\.git$/, '');
  }
}

/** The repo's `origin` remote, or null (not a repo / no origin). Never throws. */
export function gitOrigin(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const trimmed = out.trim();
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}

/**
 * The host of the key a git repo with no `origin` remote is bound under. `.invalid`
 * is a reserved TLD, so no real remote can ever normalise to it.
 *
 * KEEP IN SYNC with `LOCAL_REPO_HOST` in `src/hooks/_shared.mjs` (pinned by
 * `parity.test.ts`).
 */
export const LOCAL_REPO_HOST = 'local-repo.harbor.invalid';

/**
 * The key for a git repo with no `origin` remote: its first commit, as
 * `https://local-repo.harbor.invalid/<sha>`. A repo made on this machine and never
 * pushed is still a repo, and a person trying Harbor on one should be able to bind it.
 * The first commit stays the same when the folder is moved or renamed; a repo with
 * several roots (a merged history) takes the smallest sha, so the key never depends
 * on the order git prints them. `''` when `cwd` is not a git repo or has no commit
 * yet. Never throws.
 *
 * KEEP IN SYNC with `localRepoKey` in `src/hooks/_shared.mjs`.
 */
export function localRepoKey(cwd: string): string {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-list', '--max-parents=0', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const roots = out
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter((line) => /^[0-9a-f]{40,64}$/.test(line))
      .sort();
    return roots.length === 0 ? '' : `https://${LOCAL_REPO_HOST}/${roots[0]}`;
  } catch {
    return '';
  }
}

/** Whether `origin` is a {@link localRepoKey}, not a real remote. */
export function isLocalRepoKey(origin: string): boolean {
  return origin.startsWith(`https://${LOCAL_REPO_HOST}/`);
}

/**
 * The key a working directory's repo is bound under: its normalised `origin`, else,
 * in a git repo with no remote, its {@link localRepoKey}. `''` when neither.
 */
export function repoOrigin(cwd: string): string {
  return normalizeOriginUrl(gitOrigin(cwd)) || localRepoKey(cwd);
}

/**
 * The key a folder is keyed on by itself, before work outside a repo is considered:
 * its remote, or its {@link localRepoKey} when that is bound (in `origins`). A repo
 * with no remote holds nobody else's code, as a plain folder does, so until it is
 * bound it goes where work outside a repo goes. `''` when neither.
 */
export function ownOrigin(cwd: string, origins: readonly string[]): string {
  const remote = normalizeOriginUrl(gitOrigin(cwd));
  if (remote !== '') return remote;
  const local = localRepoKey(cwd);
  return local !== '' && origins.includes(local) ? local : '';
}

/**
 * The key a workspace's "work outside a repo" setting is stored under: a reserved
 * repo binding whose Space is the one someone with manage rights picked. `.invalid` is a reserved
 * TLD, so no real remote can ever normalise to it. Already normalised.
 *
 * KEEP IN SYNC with `OUTSIDE_REPOS_ORIGIN` in `src/hooks/_shared.mjs` (pinned by
 * `parity.test.ts`) and with the backend's copy beside `normalizeOriginUrl`.
 */
export const OUTSIDE_REPOS_ORIGIN = 'https://outside-repos.harbor.invalid';

/**
 * The origin this folder's work is keyed on: its own git origin, or, in a folder
 * with none other than the home folder itself ({@link isHomeFolder}), the reserved
 * key when this machine's allowlist says the workspace sends that work to a Space.
 * `''` when neither. A folder WITH an origin never falls back to the reserved key,
 * bound or not. The hooks' `sessionOrigin` is the other copy of this rule.
 */
export function effectiveOrigin(cwd: string, origins: readonly string[]): string {
  const own = ownOrigin(cwd, origins);
  if (own !== '') return own;
  if (isHomeFolder(cwd)) return '';
  return origins.includes(OUTSIDE_REPOS_ORIGIN) ? OUTSIDE_REPOS_ORIGIN : '';
}

/**
 * Whether `cwd` is the person's home folder itself, not a folder inside it. An
 * agent started right there never uses the Space for work outside a repo:
 * people start agents in `~` for personal things. Folders inside it still
 * count, and a home folder that is a git repo with an origin is keyed on that
 * origin, as any repo is.
 *
 * `homedir()` is read on every call; it honours `HOME`, which is how a test
 * points it at a temp folder. Keep in sync with `isHomeFolder` in
 * `src/hooks/_shared.mjs`.
 */
export function isHomeFolder(cwd: string): boolean {
  const real = (path: string): string => {
    try {
      // `.native` returns the real case on macOS, so `cd /users/me` is still home.
      return realpathSync.native(resolve(path));
    } catch {
      return resolve(path);
    }
  };
  return cwd !== '' && real(cwd) === real(homedir());
}

/** An origin as a person reads it: the reserved key is "folders outside a repo", never its URL. */
export function displayOrigin(origin: string): string {
  if (origin === OUTSIDE_REPOS_ORIGIN) return 'folders outside a repo';
  if (isLocalRepoKey(origin)) return 'this repo (no git remote)';
  return origin;
}

/**
 * The repository's top level, or null.
 *
 * `cwd` is not the repo root and assuming it is fails silently. Anything
 * that reads a repo-relative path we own - `.claude/docs/`, and the manifest in
 * it - has to resolve from the top level, or running `harbor doctor` from
 * `packages/backend` reports *no documents here* for a repo that has a dozen.
 *
 * Not part of the keep-in-sync contract above: that covers
 * `normalizeOriginUrl`, whose three copies must agree character for character.
 */
export function gitRoot(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const trimmed = out.trim();
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}
