/**
 * The Changes tab's data: what the agent changed in a chat's folder, as the
 * desktop app reads it (`packages/desktop/src/thread-changes.ts`), and the
 * unified diff of each file split into lines the panel can draw. Pure, so it
 * is tested without a page.
 */

export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";

/** Why a file has no patch: binary, too big on its own, or past the 200 KB cap. */
export type PatchSkip = "binary" | "large" | "limit";

export interface ChangedFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: FileChangeStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string | null;
  readonly skipped: PatchSkip | null;
  /** The patch stops early: the rest is over the cap. */
  readonly cut: boolean;
  readonly untracked: boolean;
}

export interface ChangesBase {
  readonly ref: string;
  readonly sha: string;
}

export type ThreadChangesReply =
  | {
      ok: true;
      state: "repo";
      root: string;
      branch: string | null;
      base: ChangesBase | null;
      files: ChangedFile[];
      truncated: boolean;
      /** Files a live file rule matches; absent when the rules could not be asked. */
      flags?: RuleFlag[];
    }
  | { ok: true; state: "not-a-repo" }
  | { ok: false; error: string };

/** How a rule is held: counted only, asked about first, or refused. */
export type RuleMode = "observe" | "hold" | "block";

/** A rule a changed file breaks, in the rule's own words. */
export interface BrokenRule {
  readonly ruleId: string;
  readonly mode: RuleMode;
  readonly text: string;
}

/** A changed file a live rule matches, by the guard's own file matcher. */
export interface RuleFlag {
  /** From the repo's top folder, as `ChangedFile.path`. */
  readonly path: string;
  readonly rules: readonly BrokenRule[];
}

/** The part of `window.harbor` the Changes tab uses; absent in a browser and in an app from before it. */
export interface ChangesBridge {
  threadChanges?(request: {
    cwd: string;
    /** The chat's own files, absolute or from `cwd`: their diffs get the cap first. */
    focus?: string[];
  }): Promise<ThreadChangesReply>;
}

/** The bridge, read at call time so a test can install or remove it. */
export function changesBridge(): ChangesBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as ChangesBridge | undefined) ?? null;
}

/** What the tab shows: the files, or a plain state. */
export type ChangesView =
  | {
      kind: "files";
      files: ChangedFile[];
      branch: string | null;
      truncated: boolean;
      /** The repo's top folder: the files' paths are from it. */
      root: string;
      /** The rules each flagged file breaks, by path; empty when none or when they could not be asked. */
      broken: ReadonlyMap<string, readonly BrokenRule[]>;
    }
  | { kind: "clean"; branch: string | null }
  | { kind: "not-a-repo" };

/** The reply as the panel reads it; throws the desktop's own words on a failure. */
export function viewOf(reply: ThreadChangesReply): ChangesView {
  if (!reply.ok) throw new Error(reply.error);
  if (reply.state === "not-a-repo") return { kind: "not-a-repo" };
  if (reply.files.length === 0) return { kind: "clean", branch: reply.branch };
  return {
    kind: "files",
    files: reply.files,
    branch: reply.branch,
    truncated: reply.truncated,
    root: reply.root,
    broken: new Map((reply.flags ?? []).map((flag) => [flag.path, flag.rules])),
  };
}

/** A path with `.` and `..` steps and doubled slashes taken out, absolute in, absolute out. */
function tidyPath(path: string): string {
  const out: string[] = [];
  for (const step of path.split("/")) {
    if (step === "" || step === ".") continue;
    if (step === "..") out.pop();
    else out.push(step);
  }
  return `/${out.join("/")}`;
}

/** The same folder as macOS spells it both ways: `/tmp` is `/private/tmp`. */
function bare(path: string): string {
  return path.replace(/^\/private(?=\/(?:tmp|var|etc)\/)/, "");
}

/**
 * The files this chat changed, from the repo's top folder as the Changes tab names
 * them: each path the agent wrote (absolute, or from the chat's folder) placed in the
 * repo at `root`. A file outside the repo is left out.
 */
export function chatPaths(
  edited: readonly string[],
  root: string,
  cwd: string | null,
): Set<string> {
  const top = bare(tidyPath(root));
  const out = new Set<string>();
  for (const path of edited) {
    let full: string;
    if (path.startsWith("/")) full = path;
    else if (path.startsWith("~")) continue;
    else if (cwd) full = `${cwd}/${path}`;
    else continue;
    const tidy = bare(tidyPath(full));
    if (tidy.startsWith(`${top}/`)) out.add(tidy.slice(top.length + 1));
  }
  return out;
}

/** The changed files this chat made: a renamed file counts by either name. */
export function chatFiles(
  files: readonly ChangedFile[],
  paths: ReadonlySet<string>,
): ChangedFile[] {
  return files.filter(
    (file) =>
      paths.has(file.path) ||
      (file.oldPath !== null && paths.has(file.oldPath)),
  );
}

export interface ChangeTotals {
  files: number;
  additions: number;
  deletions: number;
}

export function totalsOf(files: readonly ChangedFile[]): ChangeTotals {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { files: files.length, additions, deletions };
}

/** "src/km/" and "panel.tsx": the folder is drawn quieter than the name. */
export function splitPath(path: string): { folder: string; name: string } {
  const slash = path.lastIndexOf("/");
  if (slash === -1) return { folder: "", name: path };
  return { folder: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

/** One drawn line of a diff. */
export type DiffLine =
  | { kind: "hunk"; text: string; section: string }
  | { kind: "add"; text: string; newNo: number }
  | { kind: "del"; text: string; oldNo: number }
  | { kind: "context"; text: string; oldNo: number; newNo: number }
  /** Git's "\ No newline at end of file", said in plain words. */
  | { kind: "note"; text: string };

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

/**
 * The lines of one file's unified diff, numbered on both sides. The header
 * (`diff --git`, `index`, `---`, `+++`, mode and rename lines) is left out:
 * the file row already says what it says.
 */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const rows = patch.split("\n");
  // A patch ends with a newline: the empty string after it is not a line.
  if (rows[rows.length - 1] === "") rows.pop();
  for (const row of rows) {
    const hunk = HUNK.exec(row);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      out.push({ kind: "hunk", text: row, section: hunk[3] ?? "" });
      continue;
    }
    if (!inHunk) continue;
    const mark = row.charAt(0);
    const text = row.slice(1);
    if (mark === "+") {
      out.push({ kind: "add", text, newNo });
      newNo += 1;
    } else if (mark === "-") {
      out.push({ kind: "del", text, oldNo });
      oldNo += 1;
    } else if (mark === " " || row === "") {
      out.push({ kind: "context", text, oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    } else if (mark === "\\") {
      out.push({ kind: "note", text: "No newline at end of file" });
    } else {
      // A second file's header (never in one file's patch) ends the hunks.
      inHunk = false;
    }
  }
  return out;
}

/** Why a file shows no diff, in plain words; null when it has one. */
export function skipReason(file: ChangedFile): string | null {
  if (file.skipped === "binary")
    return "Binary file. Its changes are not shown.";
  if (file.skipped === "large") return "This file is too big to show.";
  if (file.skipped === "limit") {
    return "Left out: the changes above already fill the 200 KB Harbor shows.";
  }
  if (file.patch !== null && !/^@@ /m.test(file.patch)) {
    if (file.status === "renamed") return "Renamed, with no change inside.";
    if (file.status === "added") return "Empty file.";
    return "Only the file's mode changed.";
  }
  return null;
}

/** The status in a word, for a screen reader and a tooltip. */
export function statusWord(file: ChangedFile): string {
  if (file.untracked) return "New, not tracked by git yet";
  if (file.status === "renamed" && file.oldPath)
    return `Renamed from ${file.oldPath}`;
  return file.status.charAt(0).toUpperCase() + file.status.slice(1);
}

/** Which changes the tab lists: this chat's own, or everything uncommitted in the folder. */
export type ChangesScope = "chat" | "all";

export interface ScopedFiles {
  /** The scope in force: the one picked, else this chat's when it changed anything. */
  readonly scope: ChangesScope;
  /** The files listed. */
  readonly files: ChangedFile[];
  /** This chat's files; null when nobody can say which they are (no transcript, older app). */
  readonly mine: ChangedFile[] | null;
}

/**
 * The files the tab lists. With the chat's own edits known, it starts on this chat's
 * changes when there are any, since a folder several chats share shows all of their
 * work at once; a scope the person picked stays.
 */
export function scopedFiles(
  view: Extract<ChangesView, { kind: "files" }>,
  edited: readonly string[] | null | undefined,
  cwd: string | null,
  picked: ChangesScope | null,
): ScopedFiles {
  if (!edited) return { scope: "all", files: view.files, mine: null };
  const mine = chatFiles(view.files, chatPaths(edited, view.root, cwd));
  const scope = picked ?? (mine.length > 0 ? "chat" : "all");
  return { scope, files: scope === "chat" ? mine : view.files, mine };
}
