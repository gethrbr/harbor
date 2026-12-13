/**
 * The PR tab's data: a chat branch's pull requests on GitHub and their CI
 * checks, as the desktop app reads them with `gh`
 * (`packages/desktop/src/thread-prs.ts`), and the pure steps the panel needs:
 * the checks sorted failing first, the one-line summary, a check's duration,
 * the calm line each empty state shows, and the message "Send to chat" puts in
 * the box. Pure, so it is tested without a page.
 */

import type { ThreadPr, ThreadPrAction } from "./model";

export type PullRequestState = "open" | "draft" | "merged" | "closed";
export type ReviewState = "approved" | "changes" | "required" | null;

export interface PullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly state: PullRequestState;
  readonly url: string;
  readonly review: ReviewState;
  readonly mergeState: string | null;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN`; absent from an app from before the Merge button. */
  readonly mergeable?: string | null;
  /** The head commit's sha, sent back with a merge; absent from an app from before it. */
  readonly headSha?: string | null;
  readonly head: string;
  readonly base: string;
  readonly updatedAt: string | null;
  readonly mergedAt: string | null;
}

export type ThreadPrsBlocked =
  | "no-gh"
  | "signed-out"
  | "not-a-repo"
  | "no-github-remote"
  | "detached";

export type ThreadPrsReply =
  | {
      ok: true;
      state: "prs";
      repo: string;
      branch: string;
      head: string;
      pushed: boolean;
      onDefault: boolean;
      prs: PullRequestSummary[];
    }
  | { ok: true; state: ThreadPrsBlocked }
  | { ok: false; error: string };

export type CheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel";

export interface PrCheck {
  readonly name: string;
  readonly workflow: string;
  readonly bucket: CheckBucket;
  readonly state: string;
  readonly link: string;
  readonly description: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export type PrChecksReply =
  | { ok: true; checks: PrCheck[] }
  | { ok: false; error: string };

export type PullRequestReply =
  | { ok: true; pr: PullRequestSummary }
  | { ok: false; error: string };

export type MergeMethod = "squash" | "merge" | "rebase";

export type MergePullRequestReply =
  | { ok: true; method: MergeMethod }
  | { ok: false; error: string };

export type CheckLogReply =
  | { ok: true; lines: string[]; cut: boolean }
  | { ok: false; error: string };

/** The part of `window.harbor` the PR tab uses; absent in a browser and in an app from before it. */
export interface PrBridge {
  threadPullRequests?(request: { cwd: string }): Promise<ThreadPrsReply>;
  threadPrChecks?(request: {
    cwd: string;
    repo: string;
    number: number;
  }): Promise<PrChecksReply>;
  /** One pull request by repo and number: the ones the chat worked on. Absent in an app from before it. */
  threadPullRequest?(request: {
    cwd: string;
    repo: string;
    number: number;
  }): Promise<PullRequestReply>;
  threadCheckLog?(request: {
    cwd: string;
    link: string;
  }): Promise<CheckLogReply>;
  gitOpenPullRequest?(request: {
    cwd: string;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Merge one pull request with the repo's allowed method. Absent in an app from before it. */
  threadMergePullRequest?(request: {
    cwd: string;
    repo: string;
    number: number;
    head: string;
  }): Promise<MergePullRequestReply>;
}

/** The bridge, read at call time so a test can install or remove it. */
export function prBridge(): PrBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as PrBridge | undefined) ?? null;
}

/** Why the tab cannot ask at all; null when it can. */
export function cannotReadPrs(cwd: string | null): string | null {
  const bridge = prBridge();
  if (!bridge) return "Open the Harbor app to see this branch's pull requests.";
  if (
    !bridge.threadPullRequests ||
    !bridge.threadPrChecks ||
    !bridge.threadCheckLog
  ) {
    return "Restart Harbor to see pull requests here. This copy of the app was opened before they arrived.";
  }
  if (!cwd) return "Harbor does not know which folder this chat ran in.";
  return null;
}

/** The one calm line for each reason there is nothing to show. */
export const BLOCKED_WORDS: Record<ThreadPrsBlocked, string> = {
  "no-gh": "Install GitHub's gh tool to see pull requests here.",
  "signed-out":
    "The gh tool is not signed in to GitHub. Run gh auth login in a terminal, then refresh.",
  "not-a-repo":
    "This chat's folder is not a git repo, so it has no pull requests.",
  "no-github-remote":
    "This branch has no remote on GitHub, so there are no pull requests to show.",
  detached:
    "This chat's folder is not on a branch. Check out a branch to see its pull requests.",
};

export interface CheckGroups {
  readonly failing: PrCheck[];
  readonly running: PrCheck[];
  readonly passing: PrCheck[];
  /** Skipped and cancelled: shown with the passing ones, folded away. */
  readonly quiet: PrCheck[];
}

const byName = (a: PrCheck, b: PrCheck): number =>
  a.name.localeCompare(b.name, "en-US", { numeric: true });

/** The checks in the order the tab shows them: failing, running, passing, then skipped. */
export function groupChecks(checks: readonly PrCheck[]): CheckGroups {
  const pick = (buckets: readonly CheckBucket[]): PrCheck[] =>
    checks.filter((each) => buckets.includes(each.bucket)).sort(byName);
  return {
    failing: pick(["fail"]),
    running: pick(["pending"]),
    passing: pick(["pass"]),
    quiet: pick(["skipping", "cancel"]),
  };
}

/** "2 failing, 11 passing, 3 running", "All 13 checks passed", or "No checks yet". */
export function summaryLine(groups: CheckGroups): string {
  const { failing, running, passing, quiet } = groups;
  const total = failing.length + running.length + passing.length;
  if (total === 0) {
    return quiet.length > 0
      ? `${count(quiet.length)} skipped`
      : "No checks on this pull request";
  }
  if (failing.length === 0 && running.length === 0) {
    return passing.length === 1
      ? "The check passed"
      : `All ${count(passing.length)} checks passed`;
  }
  const parts: string[] = [];
  if (failing.length > 0) parts.push(`${count(failing.length)} failing`);
  if (passing.length > 0) parts.push(`${count(passing.length)} passing`);
  if (running.length > 0) parts.push(`${count(running.length)} running`);
  return parts.join(", ");
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

/** How long a check took, or has taken so far: "48s", "3m 05s", "1h 02m"; null before it starts. */
export function checkDuration(check: PrCheck, now: number): string | null {
  if (!check.startedAt) return null;
  const start = Date.parse(check.startedAt);
  const end = check.completedAt ? Date.parse(check.completedAt) : now;
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** GitHub's merge states that mean nothing blocks the merge. */
const MERGE_READY: ReadonlySet<string> = new Set(["CLEAN", "HAS_HOOKS"]);

/**
 * The Merge button shows only when the pull request is open (not a draft),
 * every check is read and none is failing or running, and GitHub says it can
 * merge now (`MERGEABLE`, merge state `CLEAN` or `HAS_HOOKS`). The desktop app
 * checks the same again before it merges.
 */
export function canMerge(
  pr: PullRequestSummary | null,
  checks: PrChecksReply | undefined,
): boolean {
  if (!pr || pr.state !== "open" || !pr.headSha) return false;
  if (pr.mergeable !== "MERGEABLE" || !MERGE_READY.has(pr.mergeState ?? ""))
    return false;
  if (!checks?.ok) return false;
  return !checks.checks.some(
    (each) => each.bucket === "fail" || each.bucket === "pending",
  );
}

/** A pull request's state in a word. */
export const STATE_WORDS: Record<PullRequestState, string> = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

/** The review decision in a few words; null when the repo asks for none. */
export function reviewWords(review: ReviewState): string | null {
  if (review === "approved") return "Approved";
  if (review === "changes") return "Changes requested";
  if (review === "required") return "Review required";
  return null;
}

/**
 * What "Send to chat" puts in the box for a failed check: which check failed
 * on which pull request, its link, the end of its log in a fence longer than
 * any run of backticks in it, and the ask.
 */
export function failureMessage(
  pr: Pick<PullRequestSummary, "number" | "title">,
  check: Pick<PrCheck, "name" | "workflow" | "link">,
  lines: readonly string[],
  cut: boolean,
): string {
  const longest = Math.max(
    0,
    ...lines.map((line) =>
      Math.max(0, ...(line.match(/`+/g) ?? []).map((ticks) => ticks.length)),
    ),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  const where = check.workflow
    ? `"${check.name}" (${check.workflow})`
    : `"${check.name}"`;
  const link = check.link ? ` ${check.link}` : "";
  const tail = cut ? `the last ${count(lines.length)} lines` : "the log";
  return `The CI check ${where} failed on pull request #${pr.number}, ${pr.title}.${link}\n\nHere is ${tail} of the failed steps:\n\n${fence}\n${lines.join("\n")}\n${fence}\n\nFind the cause and fix it.\n`;
}

/** The chat's own pull requests the tab reads at most: the ones it touched last. */
export const CHAT_PRS_MAX = 10;

/** One row of the tab: a pull request the chat worked on, or one from its branch. */
export interface PrEntry {
  /** `owner/name#n`, the repo lowercased: one per pull request. */
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  /** What the chat did to it; empty for one only its branch has. */
  readonly did: readonly ThreadPrAction[];
  /** The branch list's summary, for one that is on it. */
  readonly listed: PullRequestSummary | null;
}

export function prKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

/**
 * The tab's pull requests: the ones this chat worked on, touched last first
 * (at most `CHAT_PRS_MAX`), then the branch's own not among them, newest first.
 */
export function prEntries(
  chat: readonly ThreadPr[] | null | undefined,
  branch: { repo: string; prs: readonly PullRequestSummary[] } | null,
): PrEntry[] {
  const out: PrEntry[] = [];
  const seen = new Set<string>();
  const sameRepo = (repo: string): boolean =>
    branch !== null && branch.repo.toLowerCase() === repo.toLowerCase();
  for (const pr of (chat ?? []).slice(0, CHAT_PRS_MAX)) {
    const key = prKey(pr.repo, pr.number);
    if (seen.has(key)) continue;
    seen.add(key);
    const listed = sameRepo(pr.repo)
      ? (branch?.prs.find((each) => each.number === pr.number) ?? null)
      : null;
    out.push({
      key,
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      did: pr.did,
      listed,
    });
  }
  if (branch === null) return out;
  for (const pr of branch.prs) {
    const key = prKey(branch.repo, pr.number);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      repo: branch.repo,
      number: pr.number,
      url: pr.url,
      did: [],
      listed: pr,
    });
  }
  return out;
}

/** The chat's pull requests left out past `CHAT_PRS_MAX`. */
export function chatPrsLeftOut(
  chat: readonly ThreadPr[] | null | undefined,
): number {
  return Math.max(0, (chat?.length ?? 0) - CHAT_PRS_MAX);
}

/**
 * The rows whose checks are read: the first, and every open or draft one. A
 * chat's pull request whose state is not known yet waits until it is.
 */
export function trackedEntries(
  entries: readonly PrEntry[],
  summaryOf: (entry: PrEntry) => PullRequestSummary | null,
): PrEntry[] {
  return entries.filter((entry, at) => {
    if (at === 0) return true;
    const state = summaryOf(entry)?.state;
    return state === "open" || state === "draft";
  });
}

function plural(value: number, one: string, many: string): string {
  return value === 1 ? `1 ${one}` : `${count(value)} ${many}`;
}

/**
 * The tab's heading: "2 pull requests from this chat", then the branch's own
 * when it has others too ("and 1 from feat/cart"). Without the chat's, the
 * branch's as before: "1 pull request", "from feat/cart on acme/shop".
 */
export function prHeading(
  entries: readonly PrEntry[],
  branch: { head: string; repo: string } | null,
  leftOut = 0,
): { lead: string; rest: string | null } {
  const mine = entries.filter((entry) => entry.did.length > 0).length;
  const theirs = entries.length - mine;
  if (mine === 0) {
    return {
      lead: plural(theirs, "pull request", "pull requests"),
      rest: branch ? `from ${branch.head} on ${branch.repo}` : null,
    };
  }
  return {
    lead: `${plural(mine + leftOut, "pull request", "pull requests")} from this chat`,
    rest:
      theirs > 0 && branch ? `and ${count(theirs)} from ${branch.head}` : null,
  };
}

const ACTION_WORDS: Record<ThreadPrAction, string> = {
  opened: "opened",
  viewed: "looked at",
  checked: "checked",
  merged: "merged",
  readied: "marked ready",
  edited: "edited",
  commented: "commented on",
  reviewed: "reviewed",
  closed: "closed",
  reopened: "reopened",
};

/** "Opened, checked and merged in this chat"; null for none. "Looked at" shows only alone. */
export function didWords(did: readonly ThreadPrAction[]): string | null {
  const acts = did.length > 1 ? did.filter((each) => each !== "viewed") : did;
  if (acts.length === 0) return null;
  const words = acts.map((each) => ACTION_WORDS[each]);
  const last = words.pop() ?? "";
  const list = words.length > 0 ? `${words.join(", ")} and ${last}` : last;
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} in this chat`;
}
