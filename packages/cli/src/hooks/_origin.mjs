// Where a session is: the repo's normalised origin, its git root, and whether a
// path is inside it.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { REPO_REGISTRY_PATH, readJsonFile } from './_home.mjs';

/**
 * The repo's git remote origin, or null (non-git / no origin). Never throws.
 * `-C <cwd>` scopes it to the prompt's project dir.
 */
export function gitOrigin(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * The key a workspace's "work outside a repo" setting is stored under: a reserved
 * repo binding whose Space someone with manage rights picked. `.invalid` is a reserved TLD, so no
 * real remote normalises to it. KEEP IN SYNC with `src/origin.ts` (pinned by
 * `parity.test.ts`) and the backend's copy.
 */
export const OUTSIDE_REPOS_ORIGIN = 'https://outside-repos.harbor.invalid';

/**
 * The host of the key a git repo with no `origin` remote is bound under. KEEP IN
 * SYNC with `LOCAL_REPO_HOST` in `src/origin.ts` (pinned by `parity.test.ts`).
 */
export const LOCAL_REPO_HOST = 'local-repo.harbor.invalid';

/**
 * The key for a git repo with no `origin` remote: its first commit (the smallest sha
 * when there are several), as `https://local-repo.harbor.invalid/<sha>`. `''` outside
 * a repo or before its first commit. Never throws. KEEP IN SYNC with
 * `localRepoKey` in `src/origin.ts`.
 */
export function localRepoKey(cwd) {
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

/**
 * The origin a session is keyed on, and the one every gate in these hooks asks about: the
 * folder's own git origin, or, in a folder with none other than the home folder itself
 * (`isHomeFolder`), the reserved key when `origins` (the allowlist) holds it. `''` when neither.
 *
 * A folder with an origin never falls back to the reserved key, bound or not: a repo nobody
 * connected can be somebody else's code, and binding it is one command. Only a folder with no
 * remote goes to the Space someone with manage rights chose. Keep in sync with `effectiveOrigin` in
 * `src/origin.ts`.
 */
export function sessionOrigin(cwd, origins) {
  const remote = normalizeOriginUrl(gitOrigin(cwd) ?? '');
  if (remote) return remote;
  // A repo with no remote holds nobody else's code, as a plain folder does: bound, it
  // is keyed on itself; not bound, it goes where work outside a repo goes.
  const local = localRepoKey(cwd);
  if (local && origins instanceof Set && origins.has(local)) return local;
  if (isHomeFolder(cwd)) return '';
  return origins instanceof Set && origins.has(OUTSIDE_REPOS_ORIGIN) ? OUTSIDE_REPOS_ORIGIN : '';
}

/**
 * The origin Harbor Guard judges `cwd` by: the filed origin for its checkout, else the live remote.
 *
 * The remote is the agent's to change (`git remote set-url`), so it cannot switch the guard
 * off. The registry is written only for an origin Harbor knows (`noteCheckout`) and sits in
 * Harbor's home, which self-protection keeps the agent out of. A filed checkout is decided by
 * the registry alone, with no git call, so `mv .git .gitx` cannot fail the lookup back to the
 * live remote. The longest filed path holding `cwd` wins.
 *
 * A re-pointed checkout keeps its filed rules until `noteCheckout` or `harbor bind` files the
 * new origin. Never throws.
 */
export function guardOrigin(cwd, origins) {
  const live = sessionOrigin(cwd, origins);
  if (!(origins instanceof Set)) return live;
  const filed = filedOrigin(cwd);
  return filed !== '' && origins.has(filed) ? filed : live;
}

/** The origin `repos.json` filed for the longest checkout path holding `cwd`, or `''`. */
function filedOrigin(cwd) {
  try {
    if (typeof cwd !== 'string' || cwd === '') return '';
    const rows = readJsonFile(REPO_REGISTRY_PATH)?.repos;
    if (!Array.isArray(rows)) return '';
    const heres = new Set([resolve(cwd)]);
    try {
      heres.add(realpathSync.native(resolve(cwd)));
    } catch {
      // a folder that is gone resolves as written.
    }
    let best = null;
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue;
      if (typeof row.path !== 'string' || row.path === '' || typeof row.originUrl !== 'string') continue;
      const path = row.path.replace(/\/+$/, '') || '/';
      const holds = [...heres].some((here) => here === path || here.startsWith(path === '/' ? '/' : `${path}/`));
      if (holds && (best === null || path.length > best.path.length)) best = { path, originUrl: row.originUrl };
    }
    return best ? normalizeOriginUrl(best.originUrl) : '';
  } catch {
    return '';
  }
}

/**
 * Whether `cwd` is the person's home folder itself, not a folder inside it.
 *
 * An agent started right in `~` never uses the Space for work outside a repo: people start
 * agents there for personal things. `~/experiments` and `~/notebooks/x` still count. A home
 * folder that is a git repo with an origin (dotfiles) is keyed on that origin first, as any
 * repo is.
 *
 * `homedir()` is read on every call, not once at import: it honours `HOME`, which is how a
 * test points it at a temp folder. Keep in sync with `isHomeFolder` in `src/origin.ts`.
 */
export function isHomeFolder(cwd) {
  const real = (path) => {
    try {
      // `.native` returns the real case on macOS, so `cd /users/me` is still home.
      return realpathSync.native(resolve(path));
    } catch {
      return resolve(path);
    }
  };
  return typeof cwd === 'string' && cwd !== '' && real(cwd) === real(homedir());
}

/**
 * Where the session is, as a line the person or the agent reads names it: `in
 * this repo` (or `on this repo`), and for the reserved key `in folders outside a
 * repo`, never its URL.
 */
export function placeOf(originUrl, preposition = 'in') {
  return originUrl === OUTSIDE_REPOS_ORIGIN ? 'in folders outside a repo' : `${preposition} this repo`;
}

/**
 * The repo's toplevel directory, or null (non-git / git unavailable). Never
 * throws. The capture net needs the ROOT, not the session `cwd`: a session
 * started in a subdirectory still edits repo-local files above it.
 */
export function gitRoot(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a path through symlinks as far as the filesystem allows, so macOS's `/tmp` to
 * `/private/tmp` and `/var` to `/private/var` symlinks do not make one location compare
 * unequal.
 *
 * The path often does not exist: the transcript names files the session created and deleted.
 * So walk up to the deepest ancestor that exists, realpath that, and re-join what was peeled
 * off. The depth cap is a runaway guard; `dirname` reaching a fixed point already ends the walk.
 */
export function realpathBestEffort(path) {
  const resolved = resolve(path);
  let current = resolved;
  const peeled = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = realpathSync(current);
      return peeled.length === 0 ? real : join(real, ...peeled.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) break; // hit the filesystem root
      peeled.push(basename(current));
      current = parent;
    }
  }
  return resolved;
}

/**
 * True when `candidate` lands inside `root`. Relative candidates resolve against `cwd`; both
 * sides are realpath'd so a symlinked temp dir cannot make a foreign path look repo-local or
 * vice versa. Used by the capture net's substance gate: an edit to a scratchpad script under
 * `/tmp` is not repo work.
 */
export function isPathInside(candidate, root, cwd) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return false;
  if (typeof root !== 'string' || root.trim() === '') return false;
  const base = realpathBestEffort(resolve(root));
  const abs = realpathBestEffort(resolve(cwd ?? base, candidate));
  return abs === base || abs.startsWith(base.endsWith(sep) ? base : base + sep);
}

/** `root` → every working tree of its repo, for the life of this hook process. */
const repoWorktreesCache = new Map();

/**
 * Every working tree of the repo `root` belongs to, as `git worktree list` names
 * them: the main checkout and each linked worktree, whichever one `root` is.
 * Empty when `root` is not a git repo or git does not answer. Never throws.
 *
 * @param {string} root
 * @returns {string[]}
 */
function repoWorktrees(root) {
  const cached = repoWorktreesCache.get(root);
  if (cached) return cached;
  let trees = [];
  try {
    const out = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    trees = out
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length))
      .filter((tree) => tree !== '');
  } catch {
    trees = [];
  }
  repoWorktreesCache.set(root, trees);
  return trees;
}

/**
 * Where `candidate` sits in `root`'s repo: its path relative to the working tree holding it, or null.
 *
 * A git worktree is the same repo under another path, so a root-only test would score a
 * session working in `git worktree add <scratchpad>/wt` as having done no work. Git is asked
 * only when `root` alone says no.
 *
 * @param {string} candidate
 * @param {string} root repo root.
 * @param {string} [cwd]
 * @returns {string|null}
 */
export function repoRelativePath(candidate, root, cwd) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return null;
  if (typeof root !== 'string' || root.trim() === '') return null;
  const abs = realpathBestEffort(resolve(cwd ?? root, candidate));
  const within = (tree) => {
    const base = realpathBestEffort(resolve(tree));
    if (abs === base) return '';
    return abs.startsWith(base.endsWith(sep) ? base : base + sep) ? relative(base, abs) : null;
  };
  const inRoot = within(root);
  if (inRoot !== null) return inRoot;
  for (const tree of repoWorktrees(root)) {
    const inTree = within(tree);
    if (inTree !== null) return inTree;
  }
  return null;
}

/**
 * `isPathInside`, for ANY working tree of `root`'s repo, not only `root`. See
 * `repoRelativePath` for why.
 *
 * @param {string} candidate
 * @param {string} root repo root.
 * @param {string} [cwd]
 * @returns {boolean}
 */
export function isPathInsideRepo(candidate, root, cwd) {
  return repoRelativePath(candidate, root, cwd) !== null;
}

/**
 * PORT of `packages/backend/src/utils/origin-url.ts` `normalizeOriginUrl`.
 * KEEP IN SYNC: the allowlist match and the `originUrl` sent to the backend both
 * depend on this producing the SAME key the backend's RepoBinding write used.
 * Never throws (bare `org/repo` returns a best-effort lowercased key).
 */
export function normalizeOriginUrl(raw) {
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
        // The port is dropped. Self-hosted GitLab and Gitea hand out `ssh://git@host:2222/group/app`,
        // so the same repo over SSH and HTTPS would produce two keys. A git remote is identified by
        // its host and path; the port is how you reach it, not which repo it is.
    parsed.port = '';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    // **The trailing slash comes off BEFORE the `.git`, and that ordering is
    // the whole bug.** The pre-parse strip above is anchored at end of string,
    // so `https://github.com/org/app.git/` kept its `.git` and became a second
    // key for the same repo. Doing both here makes the order impossible to get
    // wrong again, and the pre-parse strip stays for the unparseable branch.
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
