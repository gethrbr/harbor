// Checkpoints for the turns Harbor runs: what a turn changed, and the way back.
//
// Before a turn starts, Harbor keeps the chat's working tree as a commit no branch
// points at: a temporary index (a copy of the repo's own, so unchanged files are not
// read again), `git add -A` into it (so untracked files are kept and ignored ones are
// not), `write-tree`, `commit-tree`. When the turn ends it does the same again. The
// two commits sit under `refs/harbor/checkpoints/<thread>/<turn>/before|after`, so no
// branch, tag, stash or log lists them, and the last 50 turns of a chat are kept.
// The person's branch, index and stash are never touched: no `stash`, `reset` or
// `checkout` runs here.
//
// The diff of a turn is its before against its after. "Revert to before this turn"
// writes the files back the way they were before it: only the files Harbor's turns
// changed since, and a file is removed only when it did not exist before that turn.
// The tree just before a revert is kept too (`refs/harbor/reverts/<thread>/<id>`), so
// Undo puts it back. File contents are written directly from git's objects (through
// the repo's own checkout filters), never through the index.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import type { ThreadRunEvent } from './bridge.js';
import { isThreadId } from './harbor-cli.js';
import { CHANGES_LIMITS, PatchBudget, parseRawNumstat, splitPatches, type ChangedFile } from './thread-changes.js';

/** Turns kept per chat; older ones are dropped as new ones are taken. */
export const KEEP_TURNS = 50;
/** Reverts kept per chat (each one is an Undo). */
export const KEEP_REVERTS = 50;
/** Each git call, in milliseconds: a checkpoint of a big tree may hash new files. */
export const CHECKPOINT_TIMEOUT_MS = 30_000;
/** The prompt kept with a turn, in characters: enough for the page to find the turn. */
const PROMPT_KEPT = 500;
/** Paths given to one git call at most, so a long list never passes the OS's limit. */
const PATHS_PER_CALL = 400;

/** One turn Harbor ran, as the page lists it. */
export interface CheckpointTurn {
  /** 1, 2, 3 in the order Harbor ran them in this chat (not the chat's own count). */
  turn: number;
  /** The words sent, as the page sent them, at most 500 characters. */
  prompt: string;
  startedAt: string;
  /** Null while the turn runs, or when the app quit before it ended. */
  endedAt: string | null;
  /** What the turn changed: files, lines added and removed. Zero while it runs. */
  files: number;
  additions: number;
  deletions: number;
}

/** A revert that can be undone. */
export interface CheckpointRevert {
  id: string;
  /** The turn reverted to before. */
  turn: number;
  at: string;
  /** How many files it wrote back or removed. */
  files: number;
}

export type ThreadTurnsReply = { ok: true; turns: CheckpointTurn[]; reverts: CheckpointRevert[] } | { ok: false; error: string };

/** One turn's diff, or what a revert would lose: files as the Changes tab draws them. */
export type TurnDiffReply = { ok: true; files: ChangedFile[]; truncated: boolean } | { ok: false; error: string };

/** A file the revert or Undo could not write back, and why. */
export interface RestoreFailure {
  path: string;
  reason: string;
}

export type TurnRevertReply =
  | { ok: true; revertId: string; files: number; failed: RestoreFailure[] }
  | { ok: false; error: string };

export type RevertUndoReply = { ok: true; files: number; failed: RestoreFailure[] } | { ok: false; error: string };

export interface CheckpointOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  keepTurns?: number;
  keepReverts?: number;
  now?: () => Date;
}

/** How a git call ended. */
interface GitResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  clipped: boolean;
}

class GitTimeout extends Error {}

interface GitCall {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Variables for this call only (the temporary index). */
  extra?: NodeJS.ProcessEnv;
  maxBytes?: number;
}

/** Variables from the app's own environment that would point git at another repo or index. */
const GIT_REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_COMMON_DIR'];

/** Run git without a shell; resolves with its bytes, rejects on a timeout or a missing git. */
function git(args: readonly string[], call: GitCall): Promise<GitResult> {
  return new Promise((done, fail) => {
    const env: NodeJS.ProcessEnv = { ...call.env };
    for (const name of GIT_REPO_VARS) delete env[name];
    Object.assign(env, {
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Harbor',
      GIT_AUTHOR_EMAIL: 'checkpoints@harbor.invalid',
      GIT_COMMITTER_NAME: 'Harbor',
      GIT_COMMITTER_EMAIL: 'checkpoints@harbor.invalid',
      ...call.extra,
    });
    const child = spawn(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args],
      { cwd: call.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let clipped = false;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      if (!settled) {
        settled = true;
        fail(new GitTimeout());
      }
    }, call.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (clipped) return;
      out.push(chunk);
      bytes += chunk.length;
      if (call.maxBytes !== undefined && bytes > call.maxBytes) {
        clipped = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      fail(error.code === 'ENOENT' ? new Error('git is not installed, or not on the PATH the app runs with.') : error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      done({ code: clipped ? 0 : code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), clipped });
    });
  });
}

const text = (result: GitResult): string => result.stdout.toString('utf8');

function firstLine(message: string): string {
  return message.trim().split('\n')[0]?.replace(/^(fatal|error):\s*/, '') ?? '';
}

/** A git call that must work; throws its first line of stderr when it does not. */
async function mustGit(args: readonly string[], call: GitCall): Promise<GitResult> {
  const result = await git(args, call);
  if (result.code !== 0) throw new Error(firstLine(result.stderr) || `git ${args[0] ?? ''} failed.`);
  return result;
}

/** The repo a chat runs in. */
interface Repo {
  root: string;
  /** The repo's own index, which a checkpoint copies and never writes. */
  index: string;
  /** HEAD's commit, or null before the first commit. */
  head: string | null;
}

/**
 * A ref-safe name for a thread: its id when it is plain (a UUID is), else a hash of it,
 * so an id with a space, a colon or `..` never makes a bad ref.
 */
export function threadKey(threadId: string): string {
  if (/^[A-Za-z0-9_-]{1,100}$/.test(threadId)) return threadId;
  return `h${createHash('sha256').update(threadId).digest('hex').slice(0, 40)}`;
}

const turnsPrefix = (key: string): string => `refs/harbor/checkpoints/${key}/`;
const revertsPrefix = (key: string): string => `refs/harbor/reverts/${key}/`;
const turnRef = (key: string, turn: number, side: 'before' | 'after'): string => `${turnsPrefix(key)}${turn}/${side}`;

/** What a checkpoint commit's message carries after its first line. */
type CheckpointNote =
  | { kind: 'before'; threadId: string; turn: number; prompt: string; startedAt: string; root: string }
  | { kind: 'after'; threadId: string; turn: number; endedAt: string; files: number; additions: number; deletions: number }
  | { kind: 'revert'; threadId: string; turn: number; at: string; root: string; paths: string[] };

const noteMessage = (note: CheckpointNote): string => `Harbor checkpoint\n\n${JSON.stringify(note)}\n`;

function readNote(message: string): CheckpointNote | null {
  const start = message.indexOf('{');
  if (start === -1) return null;
  try {
    const parsed: unknown = JSON.parse(message.slice(start));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const kind = (parsed as { kind?: unknown }).kind;
    return kind === 'before' || kind === 'after' || kind === 'revert' ? (parsed as CheckpointNote) : null;
  } catch {
    return null;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `{ threadId, cwd }` from the page, checked: a thread id and a full path. */
function chatOf(request: unknown): { threadId: string; cwd: string } | null {
  if (!isObject(request)) return null;
  const { threadId, cwd } = request;
  if (!isThreadId(threadId)) return null;
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd) || cwd.includes('\0')) return null;
  return { threadId, cwd };
}

const isTurn = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 1e9;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

/** Whether `path` is `root` or inside it. */
function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** A turn being run: tell it the run's events, then finish it (or drop it when the send failed). */
export interface TurnRecorder {
  readonly turn: number;
  see(event: ThreadRunEvent): void;
  /** Take the after checkpoint. Never rejects. */
  finish(): Promise<void>;
  /** The send did not start: forget the before checkpoint. Never rejects. */
  discard(): Promise<void>;
}

export class ThreadCheckpoints {
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly keepTurns: number;
  private readonly keepReverts: number;
  private readonly now: () => Date;
  /** One write at a time per repo, so two turns never take the same number. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: CheckpointOptions) {
    this.env = options.env;
    this.timeoutMs = options.timeoutMs ?? CHECKPOINT_TIMEOUT_MS;
    this.keepTurns = options.keepTurns ?? KEEP_TURNS;
    this.keepReverts = options.keepReverts ?? KEEP_REVERTS;
    this.now = options.now ?? (() => new Date());
  }

  private call(cwd: string, extra?: NodeJS.ProcessEnv, maxBytes?: number): GitCall {
    return { cwd, env: this.env, timeoutMs: this.timeoutMs, extra, maxBytes };
  }

  private async locked<T>(root: string, work: () => Promise<T>): Promise<T> {
    const before = this.locks.get(root) ?? Promise.resolve();
    const run = before.then(work, work);
    const settled = run.catch(() => undefined);
    this.locks.set(root, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(root) === settled) this.locks.delete(root);
    }
  }

  /** The repo holding `cwd`, or null when it is not in one (or the folder is gone). */
  private async repoOf(cwd: string): Promise<Repo | null> {
    try {
      if (!(await stat(cwd)).isDirectory()) return null;
    } catch {
      return null;
    }
    const top = await git(['rev-parse', '--show-toplevel'], this.call(cwd));
    if (top.code !== 0) return null;
    const root = text(top).trim();
    if (root === '') return null;
    const [indexPath, head] = await Promise.all([
      mustGit(['rev-parse', '--git-path', 'index'], this.call(root)),
      git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], this.call(root)),
    ]);
    return { root, index: resolve(root, text(indexPath).trim()), head: head.code === 0 ? text(head).trim() : null };
  }

  /**
   * The working tree as a tree object: tracked and untracked files, ignored ones left
   * out. Only a temporary index is written.
   */
  private async snapshotTree(repo: Repo): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'harbor-checkpoint-'));
    try {
      const index = join(dir, 'index');
      const extra = { GIT_INDEX_FILE: index };
      let copied = false;
      try {
        await copyFile(repo.index, index);
        // Keep the index's own time on the copy. Git trusts an entry whose stat matches
        // only when the entry is older than the index file; with a fresh time on the copy,
        // a file rewritten in the same instant at the same size would keep its old blob.
        const original = await stat(repo.index);
        await utimes(index, original.atime, original.mtime);
        copied = true;
      } catch {
        // No index yet (a fresh repo): start from HEAD, or from nothing.
      }
      if (!copied && repo.head !== null) await mustGit(['read-tree', repo.head], this.call(repo.root, extra));
      let added = await git(['add', '-A', '--ignore-errors', '--', '.'], this.call(repo.root, extra));
      if (added.code !== 0 && copied) {
        // A copied index git could not use: build it from HEAD instead.
        await rm(index, { force: true });
        if (repo.head !== null) await mustGit(['read-tree', repo.head], this.call(repo.root, extra));
        added = await git(['add', '-A', '--ignore-errors', '--', '.'], this.call(repo.root, extra));
      }
      // `--ignore-errors` goes on past a file it cannot read, and still exits 1.
      if (added.code !== 0 && !/unable to (?:index|stat|open)/.test(added.stderr)) {
        throw new Error(firstLine(added.stderr) || 'git add failed.');
      }
      return text(await mustGit(['write-tree'], this.call(repo.root, extra))).trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** A commit of `tree` on HEAD, carrying `note`; no ref points at it yet. */
  private async commitTree(repo: Repo, tree: string, note: CheckpointNote): Promise<string> {
    const parents = repo.head === null ? [] : ['-p', repo.head];
    return text(await mustGit(['commit-tree', '--no-gpg-sign', tree, ...parents, '-m', noteMessage(note)], this.call(repo.root))).trim();
  }

  /** The working tree as a commit no branch points at (see `snapshotTree`). */
  private async snapshot(repo: Repo, note: CheckpointNote): Promise<string> {
    return this.commitTree(repo, await this.snapshotTree(repo), note);
  }

  /** Every checkpoint ref of a chat, with what its commit says. */
  private async refsOf(repo: Repo, key: string): Promise<Array<{ ref: string; sha: string; note: CheckpointNote }>> {
    const listed = await mustGit(
      ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(contents)%00', turnsPrefix(key), revertsPrefix(key)],
      this.call(repo.root)
    );
    const fields = text(listed).split('\0');
    const out: Array<{ ref: string; sha: string; note: CheckpointNote }> = [];
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const ref = (fields[at] ?? '').replace(/^\n/, '');
      const note = readNote(fields[at + 2] ?? '');
      if (ref !== '' && note !== null) out.push({ ref, sha: fields[at + 1] ?? '', note });
    }
    return out;
  }

  /** Delete these refs. */
  private async deleteRefs(repo: Repo, refs: readonly string[]): Promise<void> {
    for (const ref of refs) await git(['update-ref', '-d', ref], this.call(repo.root));
  }

  /**
   * Take the before checkpoint of a turn the page asked for. Null when the chat is not
   * in a git repo, or the checkpoint could not be taken: the turn runs without one.
   */
  async begin(request: unknown): Promise<TurnRecorder | null> {
    const chat = chatOf({ threadId: isObject(request) ? request['id'] : undefined, cwd: isObject(request) ? request['cwd'] : undefined });
    if (chat === null) return null;
    const prompt = isObject(request) && typeof request['text'] === 'string' ? request['text'].trim().slice(0, PROMPT_KEPT) : '';
    try {
      const repo = await this.repoOf(chat.cwd);
      if (repo === null) return null;
      const key = threadKey(chat.threadId);
      const turn = await this.locked(repo.root, async () => {
        const refs = await this.refsOf(repo, key);
        const turns = refs.filter((each) => each.note.kind === 'before').map((each) => each.note.turn);
        const next = Math.max(0, ...turns) + 1;
        const sha = await this.snapshot(repo, {
          kind: 'before',
          threadId: chat.threadId,
          turn: next,
          prompt,
          startedAt: this.now().toISOString(),
          root: repo.root,
        });
        await mustGit(['update-ref', turnRef(key, next, 'before'), sha], this.call(repo.root));
        // The oldest turns go once a chat has more than it keeps.
        const old = refs.filter((each) => each.ref.startsWith(turnsPrefix(key)) && each.note.turn <= next - this.keepTurns);
        await this.deleteRefs(repo, old.map((each) => each.ref));
        return next;
      });
      return this.recorder(repo, chat.threadId, turn);
    } catch {
      return null;
    }
  }

  private recorder(repo: Repo, threadId: string, turn: number): TurnRecorder {
    let ownId = threadId;
    let finished = false;
    // Every page that hears the end waits for the one after checkpoint (a new Codex
    // chat's end goes to its New chat page and to the chat under Codex's id).
    let finishing: Promise<void> | null = null;
    return {
      turn,
      see: (event) => {
        // A new chat whose agent names it (Codex) is read later under the agent's id.
        if (event.kind === 'session' && event.sessionId !== threadId && isThreadId(event.sessionId)) ownId = event.sessionId;
      },
      finish: () => {
        finishing ??= (async () => {
          if (finished) return;
          finished = true;
          try {
            await this.locked(repo.root, async () => {
              const fresh = await this.repoOf(repo.root);
              if (fresh === null) return;
              const key = threadKey(threadId);
              const before = await git(['rev-parse', '-q', '--verify', `${turnRef(key, turn, 'before')}^{commit}`], this.call(fresh.root));
              if (before.code !== 0) return;
              const beforeSha = text(before).trim();
              const tree = await this.snapshotTree(fresh);
              const counts = await this.countsBetween(fresh, beforeSha, tree);
              // The counts go in the after commit's own message, so listing turns is one read.
              const noted = await this.commitTree(fresh, tree, {
                kind: 'after',
                threadId: ownId,
                turn,
                endedAt: this.now().toISOString(),
                ...counts,
              });
              const newKey = threadKey(ownId);
              await mustGit(['update-ref', turnRef(newKey, turn, 'after'), noted], this.call(fresh.root));
              if (newKey !== key) {
                await mustGit(['update-ref', turnRef(newKey, turn, 'before'), beforeSha], this.call(fresh.root));
                await git(['update-ref', '-d', turnRef(key, turn, 'before')], this.call(fresh.root));
              }
            });
          } catch {
            // A turn with no after shows nothing; the run itself went on.
          }
        })();
        return finishing;
      },
      discard: async () => {
        if (finished) return;
        finished = true;
        try {
          await git(['update-ref', '-d', turnRef(threadKey(threadId), turn, 'before')], this.call(repo.root));
        } catch {
          // best-effort
        }
      },
    };
  }

  /** Files and lines changed between two trees (or commits). */
  private async countsBetween(repo: Repo, from: string, to: string): Promise<{ files: number; additions: number; deletions: number }> {
    const listing = await mustGit(['diff', '--no-ext-diff', '--no-textconv', '-M', '--raw', '--numstat', '-z', from, to, '--'], this.call(repo.root));
    const entries = parseRawNumstat(text(listing));
    return {
      files: entries.length,
      additions: entries.reduce((sum, entry) => sum + entry.additions, 0),
      deletions: entries.reduce((sum, entry) => sum + entry.deletions, 0),
    };
  }

  /** The turns Harbor ran in a chat, and the reverts that can be undone. Reads only. */
  async list(request: unknown): Promise<ThreadTurnsReply> {
    const chat = chatOf(request);
    if (chat === null) return { ok: false, error: 'Harbor could not read the turns: the chat or its folder was not given.' };
    try {
      const repo = await this.repoOf(chat.cwd);
      if (repo === null) return { ok: true, turns: [], reverts: [] };
      const refs = await this.refsOf(repo, threadKey(chat.threadId));
      const byTurn = new Map<number, CheckpointTurn>();
      const reverts: CheckpointRevert[] = [];
      for (const { ref, note } of refs) {
        if (note.kind === 'before') {
          const kept = byTurn.get(note.turn);
          byTurn.set(note.turn, {
            files: 0,
            additions: 0,
            deletions: 0,
            endedAt: null,
            ...kept,
            turn: note.turn,
            prompt: note.prompt,
            startedAt: note.startedAt,
          });
        } else if (note.kind === 'after') {
          const kept = byTurn.get(note.turn);
          byTurn.set(note.turn, {
            prompt: '',
            startedAt: note.endedAt,
            ...kept,
            turn: note.turn,
            endedAt: note.endedAt,
            files: note.files,
            additions: note.additions,
            deletions: note.deletions,
          });
        } else {
          reverts.push({ id: ref.slice(revertsPrefix(threadKey(chat.threadId)).length), turn: note.turn, at: note.at, files: note.paths.length });
        }
      }
      const turns = [...byTurn.values()].filter((turn) => turn.prompt !== '' || turn.endedAt !== null).sort((a, b) => a.turn - b.turn);
      reverts.sort((a, b) => a.at.localeCompare(b.at));
      return { ok: true, turns, reverts };
    } catch (err) {
      return { ok: false, error: `Harbor could not read the turns: ${messageOf(err)}` };
    }
  }

  /** A turn's before and after commits, or why there are none. */
  private async turnShas(repo: Repo, key: string, turn: number): Promise<{ before: string; after: string | null; root: string | null }> {
    const [before, after] = await Promise.all([
      git(['rev-parse', '-q', '--verify', `${turnRef(key, turn, 'before')}^{commit}`], this.call(repo.root)),
      git(['rev-parse', '-q', '--verify', `${turnRef(key, turn, 'after')}^{commit}`], this.call(repo.root)),
    ]);
    if (before.code !== 0) throw new Error('Harbor has no checkpoint for that turn any more.');
    const beforeSha = text(before).trim();
    const message = await mustGit(['cat-file', 'commit', beforeSha], this.call(repo.root));
    const note = readNote(text(message));
    return { before: beforeSha, after: after.code === 0 ? text(after).trim() : null, root: note?.kind === 'before' ? note.root : null };
  }

  /** The files and patches between two commits, limited to `paths` when given. */
  private async diffBetween(repo: Repo, from: string, to: string, paths: readonly string[] | null): Promise<{ files: ChangedFile[]; truncated: boolean }> {
    const limits = CHANGES_LIMITS;
    const budget = new PatchBudget(limits.patchBytes);
    const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', paths === null ? '-M' : '--no-renames'];
    const files: ChangedFile[] = [];
    const groups: Array<readonly string[] | null> = paths === null ? [null] : chunks(paths, PATHS_PER_CALL);
    for (const group of groups) {
      const spec = group === null ? [] : [...group];
      const literal = group === null ? [] : ['--literal-pathspecs'];
      const [listing, patchText] = await Promise.all([
        mustGit([...literal, 'diff', ...flags, '--raw', '--numstat', '-z', from, to, '--', ...spec], this.call(repo.root)),
        git([...literal, 'diff', ...flags, from, to, '--', ...spec], this.call(repo.root, undefined, Math.max(0, limits.patchBytes - budget.used) + 64 * 1024)),
      ]);
      const patches = splitPatches(text(patchText));
      parseRawNumstat(text(listing)).forEach((entry, at) => {
        if (entry.binary) {
          files.push({ ...entry, patch: null, skipped: 'binary', cut: false, untracked: false });
          return;
        }
        const patch = patches[at];
        const complete = patch !== undefined && !(patchText.clipped && at === patches.length - 1);
        if (!complete) {
          budget.truncated = true;
          if (patch === undefined) {
            files.push({ ...entry, patch: null, skipped: 'limit', cut: false, untracked: false });
            return;
          }
        }
        const taken = budget.take(patch);
        files.push({ ...entry, ...taken, cut: taken.cut || !complete, untracked: false });
      });
    }
    return { files, truncated: budget.truncated };
  }

  /** What one finished turn changed: its before against its after. Reads only. */
  async turnDiff(request: unknown): Promise<TurnDiffReply> {
    const chat = chatOf(request);
    const turn = isObject(request) ? request['turn'] : undefined;
    if (chat === null || !isTurn(turn)) return { ok: false, error: 'Harbor could not read the turn: the chat or the turn was not given.' };
    try {
      const repo = await this.repoOf(chat.cwd);
      if (repo === null) return { ok: false, error: 'Harbor could not read the turn: the chat\'s folder is not a git repo any more.' };
      const shas = await this.turnShas(repo, threadKey(chat.threadId), turn);
      if (shas.after === null) return { ok: false, error: 'This turn has not finished, so there is nothing to show yet.' };
      return { ok: true, ...(await this.diffBetween(repo, shas.before, shas.after, null)) };
    } catch (err) {
      return { ok: false, error: `Harbor could not read the turn: ${messageOf(err)}` };
    }
  }

  /** The paths Harbor's turns changed from `turn` on, both sides of a rename, sorted. */
  private async pathsSince(repo: Repo, key: string, turn: number): Promise<string[]> {
    const refs = await this.refsOf(repo, key);
    const turns = [...new Set(refs.filter((each) => each.note.kind === 'before' && each.note.turn >= turn).map((each) => each.note.turn))];
    const paths = new Set<string>();
    for (const each of turns) {
      const shas = await this.turnShas(repo, key, each).catch(() => null);
      if (shas === null || shas.after === null) continue;
      const names = await mustGit(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', shas.before, shas.after, '--'], this.call(repo.root));
      for (const path of text(names).split('\0')) if (path !== '') paths.add(path);
    }
    return [...paths].sort();
  }

  /** The checks a revert needs: the repo, the turn's before, and the paths to write back. */
  private async revertPlan(
    request: unknown
  ): Promise<{ repo: Repo; threadId: string; turn: number; target: string; paths: string[] } | { error: string }> {
    const chat = chatOf(request);
    const turn = isObject(request) ? request['turn'] : undefined;
    if (chat === null || !isTurn(turn)) return { error: 'Harbor could not revert: the chat or the turn was not given.' };
    const repo = await this.repoOf(chat.cwd);
    if (repo === null) return { error: 'Harbor could not revert: the chat\'s folder is not a git repo any more.' };
    const key = threadKey(chat.threadId);
    const shas = await this.turnShas(repo, key, turn);
    if (shas.root !== null && (await realpath(shas.root).catch(() => shas.root)) !== (await realpath(repo.root).catch(() => repo.root))) {
      return { error: 'Harbor could not revert: this turn ran in another copy of the repo (a different worktree).' };
    }
    const paths = await this.pathsSince(repo, key, turn);
    return { repo, threadId: chat.threadId, turn, target: shas.before, paths };
  }

  /**
   * What "Revert to before this turn" would lose: the files Harbor's turns changed since,
   * as they are now against how they were before the turn. Writes nothing.
   */
  async revertPreview(request: unknown): Promise<TurnDiffReply> {
    try {
      const plan = await this.revertPlan(request);
      if ('error' in plan) return { ok: false, error: plan.error };
      if (plan.paths.length === 0) return { ok: true, files: [], truncated: false };
      const now = await this.snapshot(plan.repo, { kind: 'revert', threadId: plan.threadId, turn: plan.turn, at: this.now().toISOString(), root: plan.repo.root, paths: [] });
      return { ok: true, ...(await this.diffBetween(plan.repo, plan.target, now, plan.paths)) };
    } catch (err) {
      return { ok: false, error: `Harbor could not work out what a revert would change: ${messageOf(err)}` };
    }
  }

  /**
   * Put the files Harbor's turns changed since `turn` back the way they were before it.
   * The tree as it is now is kept first, so Undo can put it back.
   */
  async revert(request: unknown): Promise<TurnRevertReply> {
    try {
      const plan = await this.revertPlan(request);
      if ('error' in plan) return { ok: false, error: plan.error };
      if (plan.paths.length === 0) return { ok: false, error: 'Nothing to revert: the agent changed no files from that turn on.' };
      return await this.locked(plan.repo.root, async () => {
        const at = this.now().toISOString();
        const undo = await this.snapshot(plan.repo, { kind: 'revert', threadId: plan.threadId, turn: plan.turn, at, root: plan.repo.root, paths: plan.paths });
        const key = threadKey(plan.threadId);
        const revertId = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
        await mustGit(['update-ref', `${revertsPrefix(key)}${revertId}`, undo], this.call(plan.repo.root));
        const refs = await this.refsOf(plan.repo, key);
        const reverts = refs.filter((each) => each.note.kind === 'revert').sort((a, b) => (a.note.kind === 'revert' && b.note.kind === 'revert' ? a.note.at.localeCompare(b.note.at) : 0));
        await this.deleteRefs(plan.repo, reverts.slice(0, Math.max(0, reverts.length - this.keepReverts)).map((each) => each.ref));
        const failed = await this.restore(plan.repo, plan.target, plan.paths);
        return { ok: true, revertId, files: plan.paths.length, failed };
      });
    } catch (err) {
      return { ok: false, error: `Harbor could not revert: ${messageOf(err)}` };
    }
  }

  /** Undo a revert: the files it wrote back return to how they were just before it. */
  async undoRevert(request: unknown): Promise<RevertUndoReply> {
    const chat = chatOf(request);
    const revertId = isObject(request) ? request['revertId'] : undefined;
    if (chat === null || typeof revertId !== 'string' || !/^[a-z0-9]+-[0-9a-f]{6}$/.test(revertId)) {
      return { ok: false, error: 'Harbor could not undo: the chat or the revert was not given.' };
    }
    try {
      const repo = await this.repoOf(chat.cwd);
      if (repo === null) return { ok: false, error: 'Harbor could not undo: the chat\'s folder is not a git repo any more.' };
      const ref = `${revertsPrefix(threadKey(chat.threadId))}${revertId}`;
      return await this.locked(repo.root, async () => {
        const found = await git(['rev-parse', '-q', '--verify', `${ref}^{commit}`], this.call(repo.root));
        if (found.code !== 0) return { ok: false, error: 'Harbor could not undo: that revert is not kept any more.' };
        const sha = text(found).trim();
        const note = readNote(text(await mustGit(['cat-file', 'commit', sha], this.call(repo.root))));
        if (note?.kind !== 'revert') return { ok: false, error: 'Harbor could not undo: that revert is not one Harbor made.' };
        const failed = await this.restore(repo, sha, note.paths);
        // A revert some files could not go back from is kept: Undo can be tried again,
        // and its line stays on the page to show which files were not written.
        if (failed.length === 0) await git(['update-ref', '-d', ref], this.call(repo.root));
        return { ok: true, files: note.paths.length, failed };
      });
    } catch (err) {
      return { ok: false, error: `Harbor could not undo: ${messageOf(err)}` };
    }
  }

  /**
   * Make each of `paths` in the working tree match `commit`: written from its blob when
   * the commit has it, removed when it does not. Never through the index; never outside
   * the repo (a path whose folder leads out through a link is refused).
   */
  private async restore(repo: Repo, commit: string, paths: readonly string[]): Promise<RestoreFailure[]> {
    const entries = new Map<string, { mode: string; sha: string }>();
    for (const group of chunks(paths, PATHS_PER_CALL)) {
      const listed = await mustGit(['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', ...group], this.call(repo.root));
      for (const record of text(listed).split('\0')) {
        const tab = record.indexOf('\t');
        if (tab === -1) continue;
        const [mode = '', , sha = ''] = record.slice(0, tab).split(' ');
        entries.set(record.slice(tab + 1), { mode, sha });
      }
    }
    const rootReal = await realpath(repo.root);
    const failed: RestoreFailure[] = [];
    const wanted = new Set(paths);
    // Removals first, deepest first, so a folder that became a file (or back) is free.
    const removals = paths.filter((path) => !entries.has(path)).sort((a, b) => b.split('/').length - a.split('/').length);
    for (const path of removals) {
      try {
        const full = join(repo.root, path);
        if (!inside(rootReal, await realpath(dirname(full)).catch(() => rootReal))) throw new Error('its folder leads out of the repo.');
        const info = await lstat(full).catch(() => null);
        if (info === null) continue;
        if (info.isDirectory()) continue;
        await unlink(full);
        await this.pruneEmpty(repo.root, dirname(full));
      } catch (err) {
        failed.push({ path, reason: messageOf(err) });
      }
    }
    for (const [path, entry] of entries) {
      if (!wanted.has(path)) continue;
      try {
        await this.writeEntry(repo, rootReal, path, entry);
      } catch (err) {
        failed.push({ path, reason: messageOf(err) });
      }
    }
    return failed;
  }

  private async writeEntry(repo: Repo, rootReal: string, path: string, entry: { mode: string; sha: string }): Promise<void> {
    if (entry.mode === '160000') return; // a submodule: its own repo, left alone
    const full = join(repo.root, path);
    const folder = dirname(full);
    // The nearest folder that exists must be in the repo before anything is made under it.
    let existing = folder;
    for (;;) {
      const info = await lstat(existing).catch(() => null);
      if (info !== null) break;
      const up = dirname(existing);
      if (up === existing) break;
      existing = up;
    }
    if (!inside(rootReal, await realpath(existing))) throw new Error('its folder leads out of the repo.');
    await mkdir(folder, { recursive: true });
    if (!inside(rootReal, await realpath(folder))) throw new Error('its folder leads out of the repo.');
    const there = await lstat(full).catch(() => null);
    if (there?.isDirectory()) {
      const left = await readdir(full);
      if (left.length > 0) throw new Error('a folder with files in it is where the file goes.');
      await rmdir(full);
    }
    if (entry.mode === '120000') {
      const target = text(await mustGit(['cat-file', 'blob', entry.sha], this.call(repo.root)));
      if (there !== null && !there.isDirectory()) await unlink(full);
      await symlink(target, full);
      return;
    }
    // Through the repo's checkout filters (line endings, LFS), as a checkout would write it.
    let body = await git(['cat-file', '--filters', `--path=${path}`, entry.sha], this.call(repo.root));
    if (body.code !== 0) body = await mustGit(['cat-file', 'blob', entry.sha], this.call(repo.root));
    const temp = join(folder, `.${basename(full)}.harbor-${randomBytes(4).toString('hex')}`);
    const mode = entry.mode === '100755' ? 0o755 : 0o644;
    try {
      await writeFile(temp, body.stdout, { mode });
      await chmod(temp, mode);
      await rename(temp, full);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }

  /** Remove folders left empty by a removal, up to (never including) the repo's top. */
  private async pruneEmpty(root: string, folder: string): Promise<void> {
    let at = folder;
    while (at !== root && inside(root, at)) {
      const left = await readdir(at).catch(() => null);
      if (left === null || left.length > 0) return;
      await rmdir(at).catch(() => undefined);
      at = dirname(at);
    }
  }
}

function messageOf(err: unknown): string {
  if (err instanceof GitTimeout) return 'git took too long.';
  return err instanceof Error ? err.message : String(err);
}
