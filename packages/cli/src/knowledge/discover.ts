// Which repos to scan, and how many agent sessions this Mac had.
//
// The repos are the ones Harbor is on (`~/.harbor/repos.json`, each marked connected) plus every
// working directory the Claude Code and Codex transcripts record, each taken to
// its git top level. Only the first part of one transcript file per Claude
// project, and of each Codex session file, is read: the cwd sits near the top.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isLocalRepoKey, normalizeOriginUrl } from '../origin.js';
import { vscodeUserDirs } from '../providers/copilot.js';
import { readRepoRegistry } from '../repos.js';
import { readSyncedConfig } from '../state.js';
import type { TranscriptRoots } from '../transcripts.js';
import type { AgentId, KnowledgeRepo, KnowledgeSessions } from './contract.js';
import { isHidden, type HiddenProject } from './hidden-projects.js';
import { originOnDisk } from './tree.js';

/** How much of a transcript file is read to find its cwd. */
const HEAD_BYTES = 256 * 1024;

const CWD_FIELD = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/;

/** The first `HEAD_BYTES` of a file as text, or `null` when it cannot be read. */
async function head(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The first `"cwd"` value in a transcript's opening bytes. */
export async function cwdIn(path: string): Promise<string | null> {
  const text = await head(path);
  const match = text === null ? null : CWD_FIELD.exec(text);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return null;
  }
}

interface FileEntry {
  readonly path: string;
  readonly mtimeMs: number;
}

/** Every `.jsonl` file under `dir`, to `depth` levels below it, with its mtime. */
async function jsonlUnder(dir: string, depth: number, skipDirs: readonly string[] = []): Promise<FileEntry[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: FileEntry[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !skipDirs.includes(entry.name)) out.push(...(await jsonlUnder(path, depth - 1, skipDirs)));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    try {
      out.push({ path, mtimeMs: (await stat(path)).mtimeMs });
    } catch {
      // Gone between the listing and the stat.
    }
  }
  return out;
}

export interface Discovery {
  readonly repos: KnowledgeRepo[];
  /** Claude Code project folder name (`-Users-dev-code-shop-web`) to the repo it belongs to. */
  readonly claudeProjects: ReadonlyMap<string, string>;
  readonly sessions: KnowledgeSessions;
  /** Repos found but left out because the person hid them (`hidden-projects.ts`), by path. */
  readonly hiddenPaths: readonly string[];
  /** Claude Code project folders of hidden repos: their memory is left out too. */
  readonly hiddenClaudeProjects: ReadonlySet<string>;
}

export interface DiscoverOptions {
  readonly home: string;
  readonly claudeDir: string;
  readonly roots: TranscriptRoots;
  readonly now: number;
  /** The window `sessions` counts over. */
  readonly days: number;
  /** Folders whose repos are left out: scratch copies under the temp folder. */
  readonly skipUnder: readonly string[];
  /** Repos the person took out of Harbor (`harbor projects hide`): left out like a scratch copy. */
  readonly hidden?: readonly HiddenProject[];
}

/**
 * The git top level a cwd sits in: the nearest folder up from it holding a `.git`
 * (a folder, or a file in a worktree or submodule), as a real path, the way
 * `git rev-parse --show-toplevel` says it. Read off the disk rather than by running
 * git, which costs a process per folder. `null` for a cwd that is gone or in no repo.
 */
export function gitTopLevel(cwd: string): string | null {
  let dir: string;
  try {
    if (!statSync(cwd).isDirectory()) return null;
    dir = realpathSync(cwd);
  } catch {
    return null;
  }
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The main repo a git top level belongs to, by its git common dir, read off the disk.
 * A worktree (from `git worktree add`, Claude Code's `.claude/worktrees/*`, or a scratch
 * copy made that way) has a `.git` file naming its own git dir, whose `commondir` file
 * names the main repo's `.git`: the worktree is that repo. A repo with a `.git` folder,
 * or a submodule (its git dir has no `commondir`), is itself.
 */
export function mainRepoOf(top: string): string {
  let gitFile: string;
  try {
    const dotGit = join(top, '.git');
    if (statSync(dotGit).isDirectory()) return top;
    gitFile = readFileSync(dotGit, 'utf8');
  } catch {
    return top;
  }
  const gitDir = /^gitdir:\s*(.+)$/m.exec(gitFile)?.[1]?.trim();
  if (gitDir === undefined) return top;
  const ownDir = resolve(top, gitDir);
  let common: string;
  try {
    common = realpathSync(resolve(ownDir, readFileSync(join(ownDir, 'commondir'), 'utf8').trim()));
  } catch {
    return top;
  }
  if (basename(common) !== '.git') return top;
  const main = dirname(common);
  return existsSync(main) ? main : top;
}

/** The repo a cwd works on: its git top level, with a worktree folded into its main repo. `null` outside any repo. */
export function repoOfCwd(cwd: string): string | null {
  const top = gitTopLevel(cwd);
  return top === null ? null : mainRepoOf(top);
}

/** Claude Code's project folder name for a cwd: every character that is not a letter or digit becomes `-`. */
export function claudeProjectSlug(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Repo ids: the folder name, then `name-2`, `name-3` for a second repo of the same name, by path.
 * `origin` is the remote, as git config on disk names it; a repo with no remote gets the
 * local key Harbor bound it under (`localKeys`, from the registry), else null. `connected`:
 * the repo is in the registry (`connected`), so Harbor is on there.
 */
function withIds(
  paths: readonly string[],
  localKeys: ReadonlyMap<string, string> = new Map(),
  connected: ReadonlySet<string> = new Set(),
  syncedOrigins: ReadonlySet<string> | null = null
): KnowledgeRepo[] {
  const taken = new Set<string>();
  return [...paths].sort().map((path) => {
    const name = basename(path);
    let id = name;
    for (let n = 2; taken.has(id); n += 1) id = `${name}-${n}`;
    taken.add(id);
    const origin = originOf(path, localKeys);
    return {
      id,
      name,
      path,
      origin,
      connected: syncedOrigins !== null && origin !== null ? syncedOrigins.has(origin) : connected.has(path),
    };
  });
}

/** A repo's remote as git config on disk names it, normalized, else its local key; null for neither. */
function originOf(path: string, localKeys: ReadonlyMap<string, string>): string | null {
  // Normalized, as Harbor keys repos everywhere; this also drops any credentials in the URL.
  const origin = normalizeOriginUrl(originOnDisk(path)) || localKeys.get(path) || '';
  return origin === '' ? null : origin;
}

export async function discover(options: DiscoverOptions): Promise<Discovery> {
  const since = options.now - options.days * 24 * 60 * 60_000;
  const rootOf = new Map<string, string | null>();
  const cachedRepoOf = (cwd: string): string | null => {
    if (!rootOf.has(cwd)) rootOf.set(cwd, repoOfCwd(cwd));
    return rootOf.get(cwd) ?? null;
  };
  const localKeys = new Map<string, string>();
  const connected = new Set<string>();
  const found = new Set<string>();
  const hidden = options.hidden ?? [];
  const hiddenRoots = new Set<string>();
  const keep = (root: string | null): void => {
    if (root === null || root === options.home || root === sep) return;
    if (options.skipUnder.some((dir) => root === dir || root.startsWith(`${dir}${sep}`))) return;
    if (found.has(root) || hiddenRoots.has(root)) return;
    // Checked once per repo: its remote is read off the disk.
    if (hidden.length > 0 && isHidden({ path: root, origin: originOf(root, localKeys) }, hidden)) {
      hiddenRoots.add(root);
      return;
    }
    found.add(root);
  };

  // A repo with no remote is bound under its local key (`localRepoKey` in `origin.ts`, its first
  // commit); `harbor init` records that key here, so it is read back rather than asking git.
  // A repo in the registry is connected: `harbor init` or `bind` turned Harbor on there.
  for (const entry of await readRepoRegistry()) {
    const root = cachedRepoOf(entry.path);
    if (root !== null && isLocalRepoKey(entry.originUrl) && !localKeys.has(root)) localKeys.set(root, entry.originUrl);
    keep(root);
    if (root !== null) connected.add(root);
  }

  const byAgent: Partial<Record<AgentId, number>> = {};
  const usage = new RepoUsage(since);
  const count =(agent: AgentId, files: readonly FileEntry[]): void => {
    const recent = files.filter((file) => file.mtimeMs >= since).length;
    if (recent > 0) byAgent[agent] = (byAgent[agent] ?? 0) + recent;
  };

  // Claude Code: one folder per cwd; a subagent's transcript sits one level deeper and is not a session.
  const claudeProjects = new Map<string, string>();
  const hiddenClaudeProjects = new Set<string>(hidden.map((entry) => claudeProjectSlug(entry.path)));
  let projectDirs: string[] = [];
  try {
    projectDirs = (await readdir(options.roots.claude, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    projectDirs = [];
  }
  for (const project of projectDirs) {
    const files = await jsonlUnder(join(options.roots.claude, project), 0);
    count('claude', files);
    const ordered = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
    let cwd: string | null = null;
    for (const file of ordered) {
      cwd = await cwdIn(file.path);
      if (cwd !== null) break;
    }
    const root = cwd === null ? null : cachedRepoOf(cwd);
    keep(root);
    if (root !== null && hiddenRoots.has(root)) hiddenClaudeProjects.add(project);
    if (root !== null && found.has(root)) {
      claudeProjects.set(project, root);
      usage.add(root, 'claude', files);
    }
  }

  // Codex: `sessions/YYYY/MM/DD/rollout-*.jsonl`, the cwd on the first line.
  const codexFiles = await jsonlUnder(options.roots.codex, 4);
  count('codex', codexFiles);
  for (const file of codexFiles) {
    const cwd = await cwdIn(file.path);
    const root = cwd === null ? null : cachedRepoOf(cwd);
    keep(root);
    if (root !== null && found.has(root)) usage.add(root, 'codex', [file]);
  }

  // Cursor and VS Code's agent mode: counted, never a cwd to read, so they add no repo.
  // Cursor's transcripts carry no cwd, and its project folder is the workspace path with
  // each `/` made `-`, which cannot be read back (`a-b` may be `a/b`): a folder counts for
  // a repo only when it is exactly that repo's own path (matched below, once repos are known).
  // VS Code names its workspace folder in `workspace.json` beside the transcripts.
  const cursorFiles = new Map<string, FileEntry[]>();
  let cursorProjects: string[] = [];
  try {
    cursorProjects = (await readdir(options.roots.cursor, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    cursorProjects = [];
  }
  for (const project of cursorProjects) {
    const files = await jsonlUnder(join(options.roots.cursor, project, 'agent-transcripts'), 2);
    count('cursor', files);
    cursorFiles.set(project, files);
  }
  for (const user of vscodeUserDirs(options.home)) {
    let hashes: string[] = [];
    try {
      hashes = await readdir(join(user, 'workspaceStorage'));
    } catch {
      continue;
    }
    for (const hash of hashes) {
      const files = await jsonlUnder(join(user, 'workspaceStorage', hash, 'GitHub.copilot-chat', 'transcripts'), 1);
      count('copilot', files);
      if (!files.some((file) => file.mtimeMs >= since)) continue;
      const folder = workspaceFolder(join(user, 'workspaceStorage', hash, 'workspace.json'));
      const root = folder === null ? null : cachedRepoOf(folder);
      if (root !== null && found.has(root)) usage.add(root, 'copilot', files);
    }
  }

  const synced = await readSyncedConfig();
  const syncedOrigins =
    synced === null ? null : new Set(synced.origins.map(normalizeOriginUrl).filter(Boolean));
  const repos = withIds([...found], localKeys, connected, syncedOrigins);
  // A project folder named after a repo's own path belongs to it even with no transcript left.
  for (const repo of repos) {
    const slug = claudeProjectSlug(repo.path);
    if (!claudeProjects.has(slug)) claudeProjects.set(slug, repo.path);
    usage.add(repo.path, 'cursor', cursorFiles.get(slug.replace(/^-+/, '')) ?? []);
  }
  for (const root of hiddenRoots) hiddenClaudeProjects.add(claudeProjectSlug(root));
  const total = Object.values(byAgent).reduce((sum, n) => sum + (n ?? 0), 0);
  return {
    repos,
    claudeProjects,
    sessions: { count: total, days: options.days, byAgent, ...usage.byRepoId(repos) },
    hiddenPaths: [...hiddenRoots].sort(),
    hiddenClaudeProjects,
  };
}

/** The folder a VS Code `workspace.json` opens, as a path; `null` for a `.code-workspace`, a remote, or no file. */
function workspaceFolder(file: string): string | null {
  try {
    const folder = (JSON.parse(readFileSync(file, 'utf8')) as { folder?: unknown }).folder;
    return typeof folder === 'string' && folder.startsWith('file://') ? fileURLToPath(folder) : null;
  } catch {
    return null;
  }
}

/** Sessions in the window, and the newest one's time, per repo path per agent. */
class RepoUsage {
  private readonly counts = new Map<string, Partial<Record<AgentId, number>>>();
  private readonly newest = new Map<string, Partial<Record<AgentId, number>>>();

  constructor(private readonly since: number) {}

  add(root: string, agent: AgentId, files: readonly FileEntry[]): void {
    for (const file of files) {
      if (file.mtimeMs < this.since) continue;
      const counts = this.counts.get(root) ?? {};
      counts[agent] = (counts[agent] ?? 0) + 1;
      this.counts.set(root, counts);
      const newest = this.newest.get(root) ?? {};
      newest[agent] = Math.max(newest[agent] ?? 0, file.mtimeMs);
      this.newest.set(root, newest);
    }
  }

  /** Keyed by repo id; only repos with a session in the window. */
  byRepoId(repos: readonly KnowledgeRepo[]): Required<Pick<KnowledgeSessions, 'byRepo' | 'lastAt'>> {
    const byRepo: Required<KnowledgeSessions>['byRepo'] = {};
    const lastAt: Required<KnowledgeSessions>['lastAt'] = {};
    for (const repo of repos) {
      const counts = this.counts.get(repo.path);
      const newest = this.newest.get(repo.path);
      if (counts === undefined || newest === undefined) continue;
      byRepo[repo.id] = counts;
      const times: Partial<Record<AgentId, string>> = {};
      for (const [agent, ms] of Object.entries(newest) as [AgentId, number][]) times[agent] = new Date(ms).toISOString();
      lastAt[repo.id] = times;
    }
    return { byRepo, lastAt };
  }
}

