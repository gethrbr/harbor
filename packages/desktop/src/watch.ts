// Watching the rules files the scan found, and the agents' session folders for a
// project first used today, only while the app is open. No launchd job, no
// background process: closing the app ends the watching.

import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { claudeProjectSlug, cwdIn, repoOfCwd } from '../../cli/src/knowledge/discover.js';

/** File names whose appearance in a watched folder means a new or changed rules file. */
const RULES_NAMES = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', '.windsurfrules']);

export function isRulesFileName(name: string): boolean {
  return RULES_NAMES.has(name) || name.endsWith('.md') || name.endsWith('.mdc');
}

export interface RulesWatcher {
  /** Watch exactly these files (and their folders, for new files); stop watching the rest. */
  set(files: readonly string[]): void;
  close(): void;
}

/**
 * Calls `onChange` once, `quietMs` after the last change in a burst, so an
 * editor's save (write, rename, chmod) starts one scan, not three.
 */
export function rulesWatcher(onChange: () => void, quietMs = 2000): RulesWatcher {
  const watchers = new Map<string, FSWatcher>();
  let timer: NodeJS.Timeout | null = null;
  const poke = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, quietMs);
  };
  const add = (path: string, isFolder: boolean): void => {
    if (watchers.has(path)) return;
    try {
      const watcher = watch(path, { persistent: false }, (_event, name) => {
        if (!isFolder || (typeof name === 'string' && isRulesFileName(basename(name)))) poke();
      });
      // A file deleted under the watcher: the next scan sets the list again.
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(path);
      });
      watchers.set(path, watcher);
    } catch {
      // Gone between the scan and now: the next scan sets the list again.
    }
  };
  return {
    set(files) {
      const wanted = new Set<string>();
      for (const file of files) {
        wanted.add(file);
        wanted.add(dirname(file));
      }
      for (const [path, watcher] of watchers) {
        if (!wanted.has(path)) {
          watcher.close();
          watchers.delete(path);
        }
      }
      for (const file of files) {
        add(file, false);
        add(dirname(file), true);
      }
    },
    close() {
      if (timer !== null) clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}

/** Where the agents keep their sessions: the CLI's `transcriptRoots`. */
export interface SessionFolders {
  /** Claude Code's projects folder: one folder per working directory. */
  readonly claude: string;
  /** Codex's sessions folder: `YYYY/MM/DD/rollout-*.jsonl`, the cwd on the first line. */
  readonly codex: string;
}

export interface SessionsWatcher {
  /** The repos the last scan listed; a session in one of them is not news. Also retries a folder that was missing. */
  setKnown(repos: readonly string[]): void;
  close(): void;
}

/** The repo a Codex session file works in, from the cwd it records. */
async function codexRepoOf(file: string): Promise<string | null> {
  const cwd = await cwdIn(file);
  return cwd === null ? null : repoOfCwd(cwd);
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Calls `onNew` when an agent starts work in a project the last scan did not list, so
 * a repo first used today is scanned today (onboarding plan, O6). Kept cheap:
 *
 * - Claude Code: only its projects folder itself, for a new folder in it (a first
 *   session in a new working directory). A folder named after a known repo is not news.
 * - Codex: a new `rollout-*.jsonl` under sessions (one native watch on macOS); its cwd
 *   is read once, after the burst, and only a repo the scan does not list counts.
 *
 * A burst of events, `quietMs` long, is one call.
 */
export function sessionsWatcher(
  folders: SessionFolders,
  onNew: () => void,
  quietMs = 3000,
  repoOf: (file: string) => Promise<string | null> = codexRepoOf
): SessionsWatcher {
  let known = new Set<string>();
  let knownSlugs = new Set<string>();
  const projectsSeen = new Set<string>();
  const codexSeen = new Set<string>();
  const pendingCodex = new Set<string>();
  let projectNews = false;
  let timer: NodeJS.Timeout | null = null;
  let projectsWatcher: FSWatcher | null = null;
  let codexWatcher: FSWatcher | null = null;
  let closed = false;

  const settle = async (): Promise<void> => {
    const files = [...pendingCodex];
    pendingCodex.clear();
    let news = projectNews;
    projectNews = false;
    for (const file of files) {
      if (news) break;
      let root: string | null = null;
      try {
        root = await repoOf(file);
      } catch {
        continue;
      }
      if (root !== null && !known.has(root)) news = true;
    }
    if (news && !closed) onNew();
  };
  const poke = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void settle().catch(() => undefined);
    }, quietMs);
  };

  /** Watch `dir`, or leave it for the next scan when it is not there yet. */
  const open = (dir: string, recursive: boolean, onName: (name: string) => void, drop: () => void): FSWatcher | null => {
    if (!isDir(dir)) return null;
    try {
      const watcher = watch(dir, { persistent: false, recursive }, (_event, name) => {
        if (typeof name === 'string') onName(name);
      });
      watcher.on('error', () => {
        watcher.close();
        drop();
      });
      return watcher;
    } catch {
      return null;
    }
  };

  const watchProjects = (): void => {
    if (projectsWatcher !== null || !isDir(folders.claude)) return;
    try {
      for (const name of readdirSync(folders.claude)) projectsSeen.add(name);
    } catch {
      return;
    }
    projectsWatcher = open(
      folders.claude,
      false,
      (name) => {
        if (projectsSeen.has(name) || !isDir(join(folders.claude, name))) return;
        projectsSeen.add(name);
        if (knownSlugs.has(name)) return;
        projectNews = true;
        poke();
      },
      () => {
        projectsWatcher = null;
      }
    );
  };

  const watchCodex = (): void => {
    if (codexWatcher !== null) return;
    codexWatcher = open(
      folders.codex,
      true,
      (name) => {
        const file = basename(name);
        if (!file.startsWith('rollout-') || !file.endsWith('.jsonl') || codexSeen.has(name)) return;
        codexSeen.add(name);
        pendingCodex.add(join(folders.codex, name));
        poke();
      },
      () => {
        codexWatcher = null;
      }
    );
  };

  return {
    setKnown(repos) {
      known = new Set(repos);
      knownSlugs = new Set(repos.map(claudeProjectSlug));
      if (closed) return;
      watchProjects();
      watchCodex();
    },
    close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      projectsWatcher?.close();
      codexWatcher?.close();
      projectsWatcher = null;
      codexWatcher = null;
    },
  };
}
