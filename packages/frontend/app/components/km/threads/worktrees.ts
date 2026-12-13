/**
 * Chats in a worktree of their own ("In a new worktree" on a new chat). The
 * desktop app makes them beside the repo, under `.harbor-worktrees`, on a new
 * `harbor/<words>` branch (desktop `thread-worktrees.ts`); a chat whose folder
 * is in one carries the mark, and "Remove worktree" in its menu takes the
 * folder away, never the branch.
 */
import type { HeaderBranch } from "./chat-header-meta";
import type { AgentThread, ThreadWorkingIn } from "./model";

/** The folder Harbor's worktrees live in, beside the repo. */
export const WORKTREES_DIR = ".harbor-worktrees";

/** The worktree's own top folder when `cwd` is in one Harbor made, else null. */
export function harborWorktreeOf(cwd: string | null): string | null {
  if (!cwd) return null;
  const parts = cwd.split("/");
  const at = parts.indexOf(WORKTREES_DIR);
  if (at < 1 || at + 1 >= parts.length || parts[at + 1] === "") return null;
  return parts.slice(0, at + 2).join("/");
}

/** Whether a thread runs in a worktree Harbor made for it. */
export function inWorktree(thread: Pick<AgentThread, "cwd">): boolean {
  return harborWorktreeOf(thread.cwd) !== null;
}

/**
 * Chats whose agent moved its work out of the folder they started in: it added
 * a worktree (`git worktree add`), or works in another checkout of the same
 * repo by `cd` or by editing files there. The CLI says where (`workingIn` on
 * the chat, `cli/src/commands/thread-working.ts`). Such a chat looks like one
 * Harbor put in a worktree: the header shows the branch it works on now with
 * the worktree mark, and the PR, Changes and Scripts tabs, the terminal and
 * "open folder" use that folder. The folder it started in stays one hover (or
 * the "..." menu) away.
 */

/**
 * Where a chat works now, when the agent moved its work elsewhere; null when it
 * did not, or when that folder is gone (a worktree it removed): the terminal,
 * Changes and "open folder" then stay in the folder it started in.
 */
export function movedTo(
  thread: Pick<AgentThread, "cwd">,
  workingIn: ThreadWorkingIn | null | undefined,
): ThreadWorkingIn | null {
  if (!workingIn || workingIn.gone || workingIn.cwd === thread.cwd) return null;
  return workingIn;
}

/**
 * The chat as its folder tools see it: the folder and branch it works in now.
 * The same object when the work never moved, so memoised readers stay put.
 */
export function workingThread<T extends Pick<AgentThread, "cwd" | "branch">>(
  thread: T,
  workingIn: ThreadWorkingIn | null | undefined,
): T {
  const moved = movedTo(thread, workingIn);
  if (!moved) return thread;
  return { ...thread, cwd: moved.cwd, branch: moved.branch ?? null };
}

/** `/Users/me/code/x` as `~/code/x`, when the home is known from the path. */
function homeShort(path: string): string {
  const home = /^\/Users\/[^/]+|^\/home\/[^/]+/.exec(path)?.[0];
  return home === undefined ? path : `~${path.slice(home.length)}`;
}

/** "9:41 PM" today, "Dec 11, 9:41 PM" before. */
function sinceWords(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const time = at.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  if (at.toDateString() === now.toDateString()) return time;
  const day = at.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  return `${day}, ${time}`;
}

/** The last folder of a path: the name to show when no branch is checked out there. */
function folderName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/**
 * The header's branch: the one the chat works on now, with the worktree mark
 * when that is a worktree (Harbor's, or one the agent moved to), and where it
 * started in the hover words and the "..." menu. Null when nothing is known.
 */
export function headerBranch(
  thread: Pick<AgentThread, "cwd" | "branch">,
  workingIn: ThreadWorkingIn | null | undefined,
  now: Date = new Date(),
): HeaderBranch | null {
  const moved = movedTo(thread, workingIn);
  if (moved) {
    const where =
      moved.kind === "clone" ? "a separate clone" : "a separate worktree";
    const since = sinceWords(moved.since, now);
    const working = `Working in ${homeShort(moved.cwd)} (${where})${since ? ` since ${since}` : ""}.`;
    const started = thread.cwd
      ? `Started in ${homeShort(thread.cwd)}${thread.branch ? ` on ${thread.branch}` : ""}.`
      : null;
    return {
      name: moved.branch ?? folderName(moved.cwd),
      title: [working, started].filter(Boolean).join(" "),
      worktree: true,
      mark: moved.kind === "clone" ? "clone" : "worktree",
      lines: started ? [working, started] : [working],
    };
  }
  if (!thread.branch) return null;
  const own = inWorktree(thread);
  return {
    name: thread.branch,
    title: own
      ? `On ${thread.branch}, in a worktree of its own: ${thread.cwd ?? ""}`
      : `On ${thread.branch}`,
    worktree: own,
  };
}
