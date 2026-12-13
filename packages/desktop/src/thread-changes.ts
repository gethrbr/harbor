// What the agent changed in a chat's folder, for the Threads page's Changes tab.
//
// Read-only: git runs without a shell, with GIT_OPTIONAL_LOCKS=0 so even a
// `git diff` never rewrites the index, and every call stops after 5 seconds.
// The diff is the working tree against HEAD (what is not committed yet), with
// the files git does not track yet shown as added. Patches are capped so a
// huge change cannot flood the page.

import { spawn } from 'node:child_process';
import { lstat, open, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** How one file changed. A copy reads as added, a type change as modified. */
export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/**
 * Why a file's patch is not there: a binary file, one file too big to show, or
 * the changes before it already used the whole cap.
 */
export type PatchSkip = 'binary' | 'large' | 'limit';

export interface ChangedFile {
  /** From the repo's top folder, forward slashes. */
  path: string;
  /** Where a renamed file was before; null otherwise. */
  oldPath: string | null;
  status: FileChangeStatus;
  additions: number;
  deletions: number;
  /** Git's unified diff for this file, from its `diff --git` line; null when skipped. */
  patch: string | null;
  /** Why `patch` is null; null when it is there. */
  skipped: PatchSkip | null;
  /** The patch stops early: the rest of it is over the cap. */
  cut: boolean;
  /** Git does not track the file yet. */
  untracked: boolean;
}

/** The branch the work is measured from: the default branch's merge-base with HEAD. */
export interface ChangesBase {
  /** As git names it: `origin/main`, `main`. */
  ref: string;
  sha: string;
}

export type ThreadChangesReply =
  | {
      ok: true;
      state: 'repo';
      /** The repo's top folder. */
      root: string;
      /** Null on a detached HEAD. */
      branch: string | null;
      base: ChangesBase | null;
      files: ChangedFile[];
      /** Some patches were cut or left out, or the file list was capped. */
      truncated: boolean;
      /**
       * The files a live file rule matches, by the guard's own matcher. Absent when the
       * rules could not be asked, so the page flags nothing rather than guess.
       */
      flags?: RuleFlag[];
    }
  | { ok: true; state: 'not-a-repo' }
  | { ok: false; error: string };

export interface ChangesLimits {
  /** All the patches together, in bytes. */
  patchBytes: number;
  /** One untracked file, in bytes: a bigger one is listed with no patch. */
  untrackedBytes: number;
  /** Untracked files listed at most. */
  untrackedFiles: number;
  /** Each git call, in milliseconds. */
  timeoutMs: number;
}

export const CHANGES_LIMITS: ChangesLimits = {
  patchBytes: 200 * 1024,
  untrackedBytes: 256 * 1024,
  untrackedFiles: 300,
  timeoutMs: 5_000,
};

/** Git's empty tree: the base of a repo with no commit yet. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** How a git call ended. `clipped`: its output passed the byte cap and it was stopped. */
interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  clipped: boolean;
}

class GitTimeout extends Error {}
class GitMissing extends Error {}

interface GitOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Stop reading (and stop git) past this many bytes of stdout. */
  maxBytes?: number;
}

/** Run git with these arguments in `cwd`, no shell; rejects on a timeout or a missing git. */
function git(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...options.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      LC_ALL: 'C',
    };
    const child = spawn('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let clipped = false;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new GitTimeout()));
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (clipped) return;
      out.push(chunk);
      outBytes += chunk.length;
      if (options.maxBytes !== undefined && outBytes > options.maxBytes) {
        clipped = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err.push(chunk);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(() => reject(error.code === 'ENOENT' ? new GitMissing() : error));
    });
    child.on('close', (code) => {
      finish(() =>
        resolve({
          code: clipped ? 0 : code,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          clipped,
        })
      );
    });
  });
}

/** `cwd` when it is a string naming an absolute folder that exists; null otherwise. */
async function folderOrNull(cwd: unknown): Promise<string | null> {
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd) || cwd.includes('\0')) return null;
  try {
    return (await stat(cwd)).isDirectory() ? cwd : null;
  } catch {
    return null;
  }
}

/** One entry of `git diff --raw -z`. */
interface RawEntry {
  status: FileChangeStatus;
  path: string;
  oldPath: string | null;
}

function statusOf(letter: string): FileChangeStatus {
  if (letter === 'A' || letter === 'C') return 'added';
  if (letter === 'D') return 'deleted';
  if (letter === 'R') return 'renamed';
  return 'modified';
}

interface NumstatEntry {
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * Read `git diff --raw --numstat -z`: the raw records first (`:mode mode sha sha S\0path\0`,
 * a rename or copy with two paths), then one numstat record per file
 * (`add\tdel\tpath\0`, or `add\tdel\t\0old\0new\0` for a rename). Both lists are in
 * the same order, so the nth count belongs to the nth file.
 */
export function parseRawNumstat(text: string): Array<RawEntry & NumstatEntry> {
  const fields = text.split('\0');
  const raw: RawEntry[] = [];
  const counts: NumstatEntry[] = [];
  let index = 0;
  while (index < fields.length) {
    const field = fields[index] ?? '';
    if (field === '') {
      index += 1;
      continue;
    }
    if (field.startsWith(':')) {
      const letter = field.trim().split(/\s+/).pop()?.charAt(0) ?? 'M';
      const twoPaths = letter === 'R' || letter === 'C';
      const first = fields[index + 1] ?? '';
      const second = twoPaths ? (fields[index + 2] ?? '') : null;
      raw.push({
        status: statusOf(letter),
        path: second ?? first,
        oldPath: letter === 'R' ? first : null,
      });
      index += twoPaths ? 3 : 2;
      continue;
    }
    // A numstat record: "add\tdel\tpath", or "add\tdel\t" followed by two paths.
    const [add = '', del = '', ...rest] = field.split('\t');
    const binary = add === '-' && del === '-';
    counts.push({
      additions: binary ? 0 : Number.parseInt(add, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(del, 10) || 0,
      binary,
    });
    index += rest.join('\t') === '' ? 3 : 1;
  }
  return raw.map((entry, at) => ({ ...entry, ...(counts[at] ?? { additions: 0, deletions: 0, binary: false }) }));
}

/** Split `git diff` output into one patch per file, in order. The last one may be cut short. */
export function splitPatches(text: string): string[] {
  if (text === '') return [];
  const parts = text.split(/^(?=diff --git )/m);
  return parts.filter((part) => part.startsWith('diff --git '));
}

/** `text` cut to at most `bytes` UTF-8 bytes, at the end of a line. */
function cutAtLine(text: string, bytes: number): string {
  const head = Buffer.from(text, 'utf8').subarray(0, Math.max(0, bytes)).toString('utf8');
  const lastBreak = head.lastIndexOf('\n');
  return lastBreak === -1 ? '' : head.slice(0, lastBreak + 1);
}

/** Hands out the patch byte budget, file by file, in list order. */
export class PatchBudget {
  used = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  /** The patch to keep for one file, cut to what is left of the budget. */
  take(patch: string): { patch: string | null; skipped: PatchSkip | null; cut: boolean } {
    const size = Buffer.byteLength(patch, 'utf8');
    const left = this.limit - this.used;
    if (size <= left) {
      this.used += size;
      return { patch, skipped: null, cut: false };
    }
    this.truncated = true;
    // Only a cut that still shows a hunk is worth keeping.
    const kept = left > 1024 ? cutAtLine(patch, left) : '';
    if (!/^@@ /m.test(kept)) {
      this.used = this.limit;
      return { patch: null, skipped: 'limit', cut: false };
    }
    this.used += Buffer.byteLength(kept, 'utf8');
    return { patch: kept, skipped: null, cut: true };
  }
}

/** True when the first bytes hold a NUL: git's own test for a binary file. */
function looksBinary(head: Buffer): boolean {
  return head.includes(0);
}

/** An untracked file as a patch from nothing, the way `git diff --no-index /dev/null` would print it. */
export function addedFilePatch(path: string, text: string): { patch: string; additions: number } {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = text === '' ? [] : body.split('\n');
  const header = `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`;
  if (lines.length === 0) return { patch: header, additions: 0 };
  const hunk = `@@ -0,0 +1${lines.length === 1 ? '' : `,${lines.length}`} @@\n`;
  const added = lines.map((line) => `+${line}\n`).join('');
  const noNewline = text.endsWith('\n') ? '' : '\\ No newline at end of file\n';
  return { patch: header + hunk + added + noNewline, additions: lines.length };
}

/** Read one untracked file (never through a link), within the byte cap. */
async function readUntracked(
  root: string,
  path: string,
  limits: ChangesLimits
): Promise<{ kind: 'text'; text: string } | { kind: 'binary' } | { kind: 'large' } | { kind: 'skip' }> {
  const full = join(root, path);
  let info;
  try {
    info = await lstat(full);
  } catch {
    return { kind: 'skip' };
  }
  if (!info.isFile()) return { kind: 'skip' };
  if (info.size > limits.untrackedBytes) return { kind: 'large' };
  const handle = await open(full, 'r');
  try {
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (looksBinary(bytes.subarray(0, 8000))) return { kind: 'binary' };
    return { kind: 'text', text: bytes.toString('utf8') };
  } finally {
    await handle.close();
  }
}

/** The default branch to measure from: origin's HEAD, else a local main or master. */
async function readBase(options: GitOptions): Promise<ChangesBase | null> {
  const remoteHead = await git(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], options);
  const candidates = [remoteHead.code === 0 ? remoteHead.stdout.trim() : '', 'main', 'master'].filter(Boolean);
  for (const ref of candidates) {
    const found = await git(['rev-parse', '-q', '--verify', `${ref}^{commit}`], options);
    if (found.code !== 0) continue;
    const base = await git(['merge-base', 'HEAD', ref], options);
    if (base.code !== 0) return null;
    return { ref, sha: base.stdout.trim() };
  }
  return null;
}

export const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/'];

/** Paths asked to come first, at most: a chat's own files, a few dozen in practice. */
export const FOCUS_MAX = 500;

/** The same folder as macOS spells it both ways: `/tmp` is `/private/tmp`. */
function bare(path: string): string {
  return path.replace(/^\/private(?=\/(?:tmp|var|etc)\/)/, '');
}

/**
 * The repo paths (from `root`, forward slashes) of `focus`: each one absolute, or from
 * the chat's folder. A path outside the repo, or not a string, is left out.
 */
export function focusPaths(focus: unknown, root: string, folder: string): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(focus)) return out;
  const top = bare(resolve(root));
  for (const each of focus.slice(0, FOCUS_MAX)) {
    if (typeof each !== 'string' || each === '' || each.includes('\0')) continue;
    const full = bare(resolve(folder, each));
    const rel = relative(top, full);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    out.add(rel.split(sep).join('/'));
  }
  return out;
}

/**
 * The path a one-file patch is for, from its header: `+++ b/<path>`, `rename to <path>`, or
 * the two equal halves of `diff --git a/<path> b/<path>` (a mode change, a deletion). Null
 * when git quoted it or the halves differ.
 */
export function patchPath(patch: string): string | null {
  const lines = patch.split('\n', 12);
  for (const line of lines) {
    if (line.startsWith('@@')) break;
    if (line.startsWith('+++ b/')) return line.slice(6);
    if (line.startsWith('rename to ')) return line.slice(10);
  }
  const head = lines[0] ?? '';
  const body = head.slice('diff --git '.length);
  if (!body.startsWith('a/') || (body.length - 5) % 2 !== 0) return null;
  const half = (body.length - 5) / 2;
  const left = body.slice(2, 2 + half);
  const right = body.slice(2 + half + 3);
  return body.slice(2 + half, 2 + half + 3) === ' b/' && left === right ? left : null;
}

/** One file before the budget is handed out: its patch as git gave it, and whether it is whole. */
interface Pending {
  file: ChangedFile;
  /** Undefined: the patch stream stopped before it (or binary, or too big, already settled). */
  patch: string | undefined;
  complete: boolean;
  settled: boolean;
}

/**
 * The changes in the repo that holds `cwd`: uncommitted work against HEAD,
 * untracked files as added. Never writes to the repo.
 *
 * `focus` (a chat's own files) gets the patch budget first: in a folder with
 * many changes, the files the person is looking at are never the ones left out.
 */
export async function readThreadChanges(
  cwd: unknown,
  env: NodeJS.ProcessEnv = process.env,
  limits: ChangesLimits = CHANGES_LIMITS,
  focus: unknown = undefined
): Promise<ThreadChangesReply> {
  const folder = await folderOrNull(cwd);
  if (folder === null) {
    return { ok: false, error: 'Harbor could not read the changes: the chat\'s folder is gone, or it is not a full path.' };
  }
  const base: GitOptions = { cwd: folder, env, timeoutMs: limits.timeoutMs };
  try {
    const top = await git(['rev-parse', '--show-toplevel'], base);
    if (top.code !== 0) return { ok: true, state: 'not-a-repo' };
    const root = top.stdout.trim();
    const options: GitOptions = { ...base, cwd: root };
    const wanted = focusPaths(focus, root, folder);

    const [branchResult, headResult, changesBase] = await Promise.all([
      git(['symbolic-ref', '-q', '--short', 'HEAD'], options),
      git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], options),
      readBase(options).catch(() => null),
    ]);
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null;
    const from = headResult.code === 0 ? headResult.stdout.trim() : EMPTY_TREE;
    // A little over the cap, so the file the cap falls in can still be cut at a line.
    const patchCap = limits.patchBytes + 64 * 1024;

    const [listing, patchText, untrackedList] = await Promise.all([
      git(['diff', ...DIFF_FLAGS, '--raw', '--numstat', '-z', from, '--'], options),
      git(['diff', ...DIFF_FLAGS, from, '--'], { ...options, maxBytes: patchCap }),
      git(['ls-files', '--others', '--exclude-standard', '-z'], options),
    ]);
    if (listing.code !== 0) {
      return { ok: false, error: `Harbor could not read the changes: ${firstLine(listing.stderr) || 'git diff failed.'}` };
    }

    let truncated = false;
    const patches = splitPatches(patchText.stdout);
    const entries = parseRawNumstat(listing.stdout);
    // The focused files' own patches: the whole folder's diff may stop long before them.
    const focused = new Map<string, { patch: string; complete: boolean }>();
    const focusTracked = entries.filter((entry) => !entry.binary && (wanted.has(entry.path) || (entry.oldPath !== null && wanted.has(entry.oldPath))));
    if (focusTracked.length > 0) {
      const specs = focusTracked.flatMap((entry) => (entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]));
      const own = await git(['diff', ...DIFF_FLAGS, from, '--', ...specs.map((path) => `:(literal)${path}`)], {
        ...options,
        maxBytes: patchCap,
      });
      if (own.code === 0) {
        const split = splitPatches(own.stdout);
        split.forEach((patch, at) => {
          const path = patchPath(patch);
          if (path !== null) focused.set(path, { patch, complete: !(own.clipped && at === split.length - 1) });
        });
      }
    }

    const pending: Pending[] = entries.map((entry, at) => {
      const blank: ChangedFile = { ...entry, patch: null, skipped: null, cut: false, untracked: false };
      if (entry.binary) return { file: { ...blank, skipped: 'binary' }, patch: undefined, complete: true, settled: true };
      const own = focused.get(entry.path);
      if (own) return { file: blank, patch: own.patch, complete: own.complete, settled: false };
      const patch = patches[at];
      // The patch stream stopped (the cap) before this file, or in the middle of it.
      return { file: blank, patch, complete: patch !== undefined && !(patchText.clipped && at === patches.length - 1), settled: false };
    });

    const untracked = untrackedList.stdout.split('\0').filter(Boolean);
    if (untracked.length > limits.untrackedFiles) truncated = true;
    // The focused untracked files first, so the file cap never drops one of them.
    const listed = [...untracked.filter((path) => wanted.has(path)), ...untracked.filter((path) => !wanted.has(path))].slice(
      0,
      limits.untrackedFiles
    );
    const kept = new Set(listed);
    for (const path of untracked.filter((each) => kept.has(each))) {
      const read = await readUntracked(root, path, limits);
      if (read.kind === 'skip') continue;
      const file: ChangedFile = {
        path,
        oldPath: null,
        status: 'added',
        additions: 0,
        deletions: 0,
        patch: null,
        skipped: read.kind === 'text' ? null : read.kind,
        cut: false,
        untracked: true,
      };
      if (read.kind !== 'text') {
        pending.push({ file, patch: undefined, complete: true, settled: true });
        continue;
      }
      const made = addedFilePatch(path, read.text);
      file.additions = made.additions;
      pending.push({ file, patch: made.patch, complete: true, settled: false });
    }

    // The budget goes to the focused files first, then to the rest in list order.
    const isFocused = (each: Pending): boolean =>
      wanted.has(each.file.path) || (each.file.oldPath !== null && wanted.has(each.file.oldPath));
    const budget = new PatchBudget(limits.patchBytes);
    for (const each of [...pending.filter(isFocused), ...pending.filter((one) => !isFocused(one))]) {
      if (each.settled) continue;
      if (each.patch === undefined) {
        budget.truncated = true;
        each.file.skipped = 'limit';
        continue;
      }
      if (!each.complete) budget.truncated = true;
      const taken = budget.take(each.patch);
      Object.assign(each.file, taken, { cut: taken.cut || !each.complete });
    }

    const files = pending.map((each) => each.file);
    return { ok: true, state: 'repo', root, branch, base: changesBase, files, truncated: truncated || budget.truncated };
  } catch (err) {
    if (err instanceof GitTimeout) {
      return { ok: false, error: `Harbor stopped reading the changes: git took longer than ${limits.timeoutMs / 1000} seconds.` };
    }
    if (err instanceof GitMissing) {
      return { ok: false, error: 'Harbor could not read the changes: git is not installed, or not on the PATH the app runs with.' };
    }
    return { ok: false, error: `Harbor could not read the changes: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.replace(/^(fatal|error):\s*/, '') ?? '';
}

/** A file in the changes that a live rule matches, and the rules in their own words. */
export interface RuleFlag {
  /** From the repo's top folder, as in `files`. */
  path: string;
  rules: { ruleId: string; mode: 'observe' | 'hold' | 'block'; text: string }[];
}

/**
 * Asks the guard's file rules about files in `root`: each target is `edit:<path>` or
 * `write:<path>`. Null when it cannot answer.
 */
export type CheckFiles = (root: string, targets: readonly string[]) => Promise<RuleFlag[] | null>;

/** Files asked about at most: the CLI checks the first 2,000 too. */
export const RULE_CHECK_MAX = 2_000;

/** How long one answer is reused: the tab reads the changes every 5 seconds while the agent works. */
export const RULE_CHECK_TTL_MS = 30_000;

/**
 * What the file rules are asked about each change: a new file as a write, a changed one
 * as an edit, so a rule on editing an applied migration never flags a new migration. A
 * deleted file is left out: the file rules judge writes, and a deletion is a command.
 */
export function ruleTargets(files: readonly ChangedFile[]): string[] {
  return files
    .filter((file) => file.status !== 'deleted')
    .slice(0, RULE_CHECK_MAX)
    .map((file) => `${file.status === 'modified' ? 'edit' : 'write'}:${file.path}`);
}

/**
 * Adds `flags` to a repo's changes, asking `check` once per set of files and reusing the
 * answer for {@link RULE_CHECK_TTL_MS}, so the 5-second poll does not start the CLI each
 * time. A failed check leaves `flags` out and is not kept, so the next read asks again.
 */
export function ruleFlagger(
  check: CheckFiles,
  now: () => number = Date.now
): (reply: ThreadChangesReply) => Promise<ThreadChangesReply> {
  const kept = new Map<string, { at: number; flags: RuleFlag[] }>();
  return async (reply) => {
    if (!reply.ok || reply.state !== 'repo') return reply;
    const targets = ruleTargets(reply.files);
    if (targets.length === 0) return { ...reply, flags: [] };
    const key = `${reply.root}\0${targets.join('\0')}`;
    const hit = kept.get(key);
    if (hit !== undefined && now() - hit.at < RULE_CHECK_TTL_MS) return { ...reply, flags: hit.flags };
    const flags = await check(reply.root, targets).catch(() => null);
    if (flags === null) return reply;
    // One answer per repo is enough to keep: a newer set of files replaces it.
    for (const other of kept.keys()) if (other.startsWith(`${reply.root}\0`)) kept.delete(other);
    kept.set(key, { at: now(), flags });
    return { ...reply, flags };
  };
}
