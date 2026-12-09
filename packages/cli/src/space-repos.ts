// Which bound repo a person means when they name one to `harbor spaces move`
// or `harbor spaces unbind`: by its folder (a path, or `.` for the repo you
// are in), by its folder's name, by the name the app shows, or by its remote.
//
// Pure: the bindings come from the server, the checkouts from this machine's
// repo registry (`repos.ts`), so a test hands both in.

import { basename, isAbsolute, resolve } from 'node:path';

import type { RepoBinding } from './api.js';
import { OUTSIDE_REPOS_ORIGIN, displayOrigin, isLocalRepoKey, normalizeOriginUrl } from './origin.js';
import type { RepoEntry } from './repos.js';

/** A bound repo, with where it is on this machine when Harbor knows. */
export interface SpaceRepo {
  readonly bindingId: string;
  readonly originUrl: string;
  readonly spaceId: string | null;
  /** What a person calls it: the folder's name, else the name the app shows, else the remote's last part. */
  readonly name: string;
  /** Its checkout on this machine; null when it was bound elsewhere. */
  readonly path: string | null;
}

/** Thrown when a name matches no bound repo, or more than one. The message says which to type. */
export class SpaceRepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpaceRepoError';
  }
}

/** The last part of a remote, without `.git`: `github.com/acme/shop-api.git` is `shop-api`. */
function remoteName(originUrl: string): string {
  const last = originUrl.replace(/\/+$/, '').split('/').at(-1) ?? originUrl;
  return last.replace(/\.git$/i, '');
}

/** Every bound repo but the reserved key for work outside a repo, with its checkout and name. */
export function spaceRepos(
  bindings: readonly RepoBinding[],
  registry: readonly RepoEntry[]
): SpaceRepo[] {
  return bindings
    .filter((b) => normalizeOriginUrl(b.originUrl) !== OUTSIDE_REPOS_ORIGIN)
    .map((b) => {
      const origin = normalizeOriginUrl(b.originUrl) || b.originUrl;
      const checkout = registry.find((r) => r.originUrl === origin) ?? null;
      const name =
        (checkout ? basename(checkout.path) : '') ||
        (b.displayName?.trim() ?? '') ||
        (isLocalRepoKey(origin) ? displayOrigin(origin) : remoteName(origin));
      return { bindingId: b.id, originUrl: origin, spaceId: b.spaceId, name, path: checkout?.path ?? null };
    });
}

/**
 * The one bound repo `wanted` names. `originOfPath` answers the repo key of a
 * folder (`repoOrigin`), so `.` or a path finds the repo it is in.
 */
export function findSpaceRepo(
  repos: readonly SpaceRepo[],
  wanted: string,
  cwd: string,
  originOfPath: (folder: string) => string
): SpaceRepo {
  const typed = wanted.trim();
  if (typed === '') throw new SpaceRepoError('Name the repo: its folder, its name, or . for the repo you are in.');

  const looksLikePath = typed === '.' || typed.startsWith('./') || typed.startsWith('../') || isAbsolute(typed) || typed.startsWith('~');
  if (looksLikePath) {
    const folder = typed.startsWith('~') ? typed.replace(/^~/, process.env['HOME'] ?? '~') : resolve(cwd, typed);
    const byPath = repos.find((r) => r.path === folder);
    if (byPath) return byPath;
    const origin = originOfPath(folder);
    const byOrigin = origin === '' ? undefined : repos.find((r) => r.originUrl === origin);
    if (byOrigin) return byOrigin;
    throw new SpaceRepoError(
      origin === ''
        ? `${folder} is not a git repo, so it is in no Space.`
        : `${basename(folder)} is not bound to Harbor yet. Turn Harbor on there first: run harbor bind in it.`
    );
  }

  const lower = typed.toLowerCase();
  const normalized = normalizeOriginUrl(typed);
  const matches = repos.filter(
    (r) =>
      r.name.toLowerCase() === lower ||
      (normalized !== '' && r.originUrl === normalized) ||
      remoteName(r.originUrl).toLowerCase() === lower
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const where = matches.map((r) => r.path ?? r.originUrl).join(', ');
    throw new SpaceRepoError(`More than one repo is called "${typed}" (${where}). Name it by its folder instead.`);
  }
  const names = repos.map((r) => r.name).join(', ');
  throw new SpaceRepoError(`No bound repo called "${typed}". Bound repos: ${names || '(none)'}`);
}
