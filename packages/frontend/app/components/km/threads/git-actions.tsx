/**
 * Git for the person, from the Changes tab: a branch bar (the branch, how far
 * it is ahead of and behind its upstream, Push, Pull request) on top, and a
 * commit box at the foot that commits exactly the files ticked in the list.
 * After a commit, a quiet line names it with Undo. The desktop app runs git
 * (`packages/desktop/src/git-actions.ts`); with no bridge, none of this shows.
 */
import { useState } from "react";

import {
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  ArrowUp,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Undo2,
} from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import type { ChangedFile, ChangesScope } from "./changes-model";
import {
  PANEL_ACTION,
  PANEL_BUTTON,
  PANEL_PRIMARY,
  PANEL_X,
  PanelNote,
} from "./panel-frame";
import { CHANGES_KEY } from "./use-thread-changes";

/** Where a chat's repo stands, as the desktop app reads it. */
export interface GitState {
  readonly root: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly defaultBranch: string | null;
  readonly onDefault: boolean;
  readonly origin: boolean;
  readonly pullRequest: boolean;
}

export type GitStatusReply =
  | ({ ok: true; state: "repo" } & GitState)
  | { ok: true; state: "not-a-repo" }
  | { ok: false; error: string };

export type GitCommitReply =
  | { ok: true; sha: string; short: string; subject: string; files: number }
  | { ok: false; error: string };

type Done = { ok: true } | { ok: false; error: string };

export type GitPushReply =
  | { ok: true; upstream: string }
  | { ok: false; error: string };

/** The part of `window.harbor` these actions use; absent in a browser and in an app from before them. */
export interface GitBridge {
  gitStatus?(request: { cwd: string }): Promise<GitStatusReply>;
  gitCommit?(request: {
    cwd: string;
    threadId: string;
    paths: string[];
    message: string;
  }): Promise<GitCommitReply>;
  gitUndoCommit?(request: {
    cwd: string;
    threadId: string;
    sha: string;
  }): Promise<Done>;
  gitPush?(request: {
    cwd: string;
    setUpstream?: boolean;
    toDefault?: boolean;
  }): Promise<GitPushReply>;
  gitOpenPullRequest?(request: { cwd: string }): Promise<Done>;
}

/** The bridge, read at call time so a test can install or remove it. */
export function gitBridge(): GitBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as GitBridge | undefined) ?? null;
}

export const GIT_KEY = ["km", "threads", "git"] as const;

/** The chat the actions are for. */
export interface GitTarget {
  readonly threadId: string;
  readonly cwd: string;
  /** The agent is answering in this chat: no commit or Undo until it stops. */
  readonly running: boolean;
  /** The chat's first prompt, for the suggested commit message. */
  readonly firstPrompt: string | null;
}

/** A commit made from the box, for the line that offers Undo. */
export interface MadeCommit {
  readonly threadId: string;
  readonly sha: string;
  readonly short: string;
  readonly subject: string;
  /** The whole message, put back in the box by Undo. */
  readonly message: string;
}

const MESSAGE_MAX = 72;

/** Replies that say go on, not what to do: never a commit message. */
const NOT_A_TASK =
  /^(?:yes|yeah|yep|yup|ok|okay|k|sure|go|go on|go ahead|do it|continue|proceed|next|thanks|thank you|ty|lgtm|sounds good|perfect|great|nice|cool|y)\b/i;

/**
 * A commit message from the chat's first prompt, when that prompt reads like a
 * task: its first line, spaces folded, a leading "please" or "can you" dropped,
 * the first letter up, cut at a word within 72 characters, no closing full stop.
 *
 * Empty (the box shows its placeholder) when it does not read like a task: fewer
 * than three words or twelve letters, a question, or a reply such as "yes",
 * "ok, go on" or "continue". A chat that starts with "yes" suggested "Yes".
 */
export function suggestCommitMessage(prompt: string | null): string {
  if (!prompt) return "";
  const line =
    prompt
      .split("\n")
      .map((each) => each.replace(/\s+/g, " ").trim())
      .find((each) => each !== "") ?? "";
  if (line.endsWith("?")) return "";
  let text = line
    .replace(/^(?:please|pls|can you|could you|would you)[,\s]+/i, "")
    .replace(/[.!?\s]+$/, "");
  const words = text.split(" ").filter((word) => /\p{L}/u.test(word));
  if (words.length < 3 || text.replace(/[^\p{L}]/gu, "").length < 12) return "";
  if (NOT_A_TASK.test(text)) return "";
  if (text.length > MESSAGE_MAX) {
    const cut = text.slice(0, MESSAGE_MAX + 1);
    const space = cut.lastIndexOf(" ");
    text = (
      space > 20 ? cut.slice(0, space) : cut.slice(0, MESSAGE_MAX)
    ).replace(/[,;:.\s]+$/, "");
  }
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The paths to commit for these files: a rename brings its old name too, so the move is whole. */
export function commitPaths(files: readonly ChangedFile[]): string[] {
  const out = new Set<string>();
  for (const file of files) {
    out.add(file.path);
    if (file.oldPath) out.add(file.oldPath);
  }
  return [...out];
}

/** Where the repo stands: read with the changes, on focus, and every 5 seconds while the agent runs. */
export function useGitStatus(
  cwd: string,
  running: boolean,
): UseQueryResult<GitStatusReply> {
  return useQuery({
    queryKey: [...GIT_KEY, cwd],
    queryFn: async () => {
      const read = gitBridge()?.gitStatus;
      if (!read) throw new Error("This copy of the app cannot read git.");
      return read({ cwd });
    },
    enabled: Boolean(gitBridge()?.gitStatus) && cwd !== "",
    refetchInterval: running ? 5_000 : false,
    refetchOnWindowFocus: true,
    staleTime: 1_000,
    retry: false,
  });
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/** "2 ahead, 1 behind origin/feat", "Up to date with origin/feat", "Not pushed yet" or "No remote to push to". */
export function trackingWords(state: GitState): string {
  if (state.head === null) return "No commits yet";
  if (state.upstream === null)
    return state.origin ? "Not pushed yet" : "No remote to push to";
  const parts: string[] = [];
  if (state.ahead > 0)
    parts.push(`${state.ahead.toLocaleString("en-US")} ahead`);
  if (state.behind > 0)
    parts.push(`${state.behind.toLocaleString("en-US")} behind`);
  if (parts.length === 0) return `Up to date with ${state.upstream}`;
  return `${parts.join(", ")} ${state.upstream}`;
}

/** The same in a few words, for the bar: "2 ahead, 1 behind", "Up to date", "Not pushed". */
export function trackingShort(state: GitState): string {
  if (state.head === null) return "No commits";
  if (state.upstream === null) return state.origin ? "Not pushed" : "No remote";
  const parts: string[] = [];
  if (state.ahead > 0)
    parts.push(`${state.ahead.toLocaleString("en-US")} ahead`);
  if (state.behind > 0)
    parts.push(`${state.behind.toLocaleString("en-US")} behind`);
  return parts.length === 0 ? "Up to date" : parts.join(", ");
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** Throws the desktop's own words on a failed reply, so a mutation's error is plain. */
function unwrap<T extends { ok: boolean }>(reply: T): Extract<T, { ok: true }> {
  if (!reply.ok)
    throw new Error(
      (reply as { error?: string }).error ?? "Git did not do it.",
    );
  return reply as Extract<T, { ok: true }>;
}

/**
 * The branch bar, on top of the Changes tab: the branch and where it stands
 * against its upstream, with Push and Pull request at the right, one height.
 * Under it, only when there is something to say: the tick a push to the
 * default branch needs, the commit made here with its Undo, what a push did,
 * and git's refusals. Shows nothing until the desktop app answers.
 */
/** The bar while git is read: its row and branch mark, a quiet bar for the name. */
function GitBarPending(): React.ReactElement {
  return (
    <div
      role="status"
      data-git-bar-pending=""
      className="flex flex-none flex-col border-b border-border"
    >
      <span className="sr-only">Reading the branch</span>
      <div
        aria-hidden
        className={cn(
          "skeleton-group flex h-10 items-center gap-2 text-xs",
          PANEL_X,
        )}
      >
        <GitBranch
          strokeWidth={1.75}
          className="size-3.5 flex-none text-text-tertiary"
        />
        <Skeleton className="h-2 w-36 rounded-sm bg-muted motion-reduce:animate-none" />
      </div>
    </div>
  );
}

export function GitBar({
  target,
  committed,
  onUndone,
}: {
  target: GitTarget;
  /** The commit made from the box in this chat, while it can still be undone. */
  committed: MadeCommit | null;
  onUndone: (commit: MadeCommit) => void;
}): React.ReactElement | null {
  const client = useQueryClient();
  const status = useGitStatus(target.cwd, target.running);
  const [toDefault, setToDefault] = useState(false);
  const [pushed, setPushed] = useState<string | null>(null);

  const refresh = (): void => {
    void client.invalidateQueries({ queryKey: GIT_KEY });
    void client.invalidateQueries({ queryKey: CHANGES_KEY });
  };

  const push = useMutation({
    mutationFn: async (setUpstream: boolean) => {
      const run = gitBridge()?.gitPush;
      if (!run) throw new Error("This copy of the app cannot push.");
      return unwrap(await run({ cwd: target.cwd, setUpstream, toDefault }));
    },
    onMutate: () => setPushed(null),
    onSuccess: (reply) => {
      setPushed(reply.upstream);
      setToDefault(false);
    },
    onSettled: refresh,
  });
  const openPr = useMutation({
    mutationFn: async () => {
      const run = gitBridge()?.gitOpenPullRequest;
      if (!run)
        throw new Error("This copy of the app cannot open a pull request.");
      return unwrap(await run({ cwd: target.cwd }));
    },
  });
  const undo = useMutation({
    mutationFn: async (commit: MadeCommit) => {
      const run = gitBridge()?.gitUndoCommit;
      if (!run) throw new Error("This copy of the app cannot undo a commit.");
      unwrap(
        await run({
          cwd: target.cwd,
          threadId: target.threadId,
          sha: commit.sha,
        }),
      );
      return commit;
    },
    onSuccess: (commit) => onUndone(commit),
    onSettled: refresh,
  });

  const reply = status.data;
  // Until git answers, the bar keeps its 40px row, so the file list under it
  // never drops when the branch arrives.
  if (status.isPending) return <GitBarPending />;
  if (!reply || !reply.ok || reply.state !== "repo") return null;
  const state: GitState = reply;
  const branch = state.branch;
  const canPush = branch !== null && state.head !== null;
  const needsTick = canPush && state.onDefault;
  const blockedByTick = needsTick && !toDefault;
  const busy = push.isPending;
  // The commit line stays while HEAD is that commit; Undo while it is not pushed yet.
  const mine =
    committed?.threadId === target.threadId && committed.sha === state.head
      ? committed
      : null;
  const undoable = state.upstream === null || state.ahead > 0;
  const setsUpstream = state.upstream === null;
  const pushTitle = setsUpstream
    ? `Push and set upstream to origin/${branch ?? ""}`
    : state.ahead === 0
      ? "Nothing to push"
      : state.behind > 0
        ? `${state.upstream} has commits this branch does not have: pull first.`
        : `Push to ${state.upstream}`;
  const errors = [push, openPr, undo].filter((action) => action.isError);

  return (
    <div
      className="flex flex-none flex-col border-b border-border"
      data-git-bar=""
    >
      <div className={cn("flex h-10 items-center gap-2 text-xs", PANEL_X)}>
        <GitBranch
          aria-hidden
          strokeWidth={1.75}
          className="size-3.5 flex-none text-text-tertiary"
        />
        <span
          title={branch ?? "Detached HEAD"}
          className="min-w-0 truncate font-mono text-2xs text-text-primary"
        >
          {branch ?? "Detached HEAD"}
        </span>
        {/* The branch gives way first; where it stands stays whole, in a few words. */}
        {branch !== null && (
          <span
            className="flex-none whitespace-nowrap text-text-tertiary"
            title={`${trackingWords(state)}, as of the last fetch`}
          >
            <span className="sr-only">{trackingWords(state)}</span>
            <span aria-hidden>{trackingShort(state)}</span>
          </span>
        )}
        <span className="flex-1" />
        {canPush && (!setsUpstream || state.origin) && (
          <button
            type="button"
            className={PANEL_BUTTON}
            disabled={
              busy || blockedByTick || (!setsUpstream && state.ahead === 0)
            }
            aria-label={setsUpstream ? pushTitle : undefined}
            title={pushTitle}
            onClick={() => push.mutate(setsUpstream)}
          >
            <ArrowUp aria-hidden strokeWidth={1.75} />
            {busy ? "Pushing…" : "Push"}
          </button>
        )}
        {state.pullRequest && (
          <button
            type="button"
            className={PANEL_BUTTON}
            aria-label="Open pull request"
            disabled={
              openPr.isPending || state.upstream === null || state.ahead > 0
            }
            title={
              state.upstream === null || state.ahead > 0
                ? "Push the branch first"
                : "Opens GitHub's form in your browser. Nothing is created until you submit it there."
            }
            onClick={() => openPr.mutate()}
          >
            <GitPullRequest aria-hidden strokeWidth={1.75} />
            {openPr.isPending ? "Opening…" : "Pull request"}
          </button>
        )}
      </div>
      {needsTick && (
        <label
          className={cn(
            "-mt-1 flex cursor-pointer items-center gap-2 pb-2 text-xs text-text-tertiary",
            PANEL_X,
          )}
        >
          <Checkbox
            checked={toDefault}
            onCheckedChange={(checked) => setToDefault(checked === true)}
            className={TICK}
          />
          <span className="min-w-0 truncate">
            Push to {branch}, the default branch
          </span>
        </label>
      )}
      {mine && (
        <div
          className={cn(
            "-mt-1 flex h-8 items-center gap-2 text-xs text-text-tertiary",
            PANEL_X,
          )}
          data-commit={mine.sha}
        >
          <GitCommitHorizontal
            aria-hidden
            strokeWidth={1.75}
            className="size-3.5 flex-none"
          />
          <span className="flex-none">Committed</span>
          <span className="flex-none font-mono text-2xs text-text-secondary">
            {mine.short}
          </span>
          <span className="min-w-0 flex-1 truncate" title={mine.subject}>
            {mine.subject}
          </span>
          {undoable && (
            <button
              type="button"
              className={PANEL_ACTION}
              disabled={undo.isPending || target.running}
              title={
                target.running
                  ? "The agent is still answering. Let it finish first."
                  : "Take the commit back. Its changes stay in your files, staged."
              }
              onClick={() => undo.mutate(mine)}
            >
              <Undo2 aria-hidden strokeWidth={1.75} />
              {undo.isPending ? "Undoing…" : "Undo"}
            </button>
          )}
        </div>
      )}
      {pushed && !push.isError && (
        <PanelNote className="-mt-1 pt-0">Pushed to {pushed}.</PanelNote>
      )}
      {errors.map((action, at) => (
        <PanelNote key={at} tone="danger" className="-mt-1 pt-0">
          {errorText(action.error, "Git did not do it.")}
        </PanelNote>
      ))}
    </div>
  );
}

/** The shadcn checkbox at the panel's size: 14px, a hairline edge, no shadow. */
export const TICK =
  "size-3.5 flex-none rounded-sm border-text-tertiary/60 shadow-none data-[state=checked]:border-text-secondary data-[state=checked]:bg-transparent data-[state=checked]:text-text-primary [&_svg]:size-3 [&_svg]:stroke-[2.5]";

/**
 * The commit box at the foot of the Changes tab: a message (the chat's first
 * prompt, when it reads like a task) and the tab's one primary action, "Commit
 * N files", for exactly the files ticked in the list. Waits while the agent is
 * answering in this chat.
 */
export function CommitBox({
  target,
  files,
  listed = files.length,
  scope,
  message,
  onMessage,
  onCommitted,
}: {
  target: GitTarget;
  /** The files ticked in the list: what the commit takes. */
  files: readonly ChangedFile[];
  /** How many files the list shows; the box hides when it shows none. */
  listed?: number;
  scope: ChangesScope;
  message: string;
  onMessage: (text: string) => void;
  onCommitted: (commit: MadeCommit) => void;
}): React.ReactElement | null {
  const client = useQueryClient();
  const commit = useMutation({
    mutationFn: async () => {
      const run = gitBridge()?.gitCommit;
      if (!run) throw new Error("This copy of the app cannot commit.");
      const text = message.trim();
      const reply = unwrap(
        await run({
          cwd: target.cwd,
          threadId: target.threadId,
          paths: commitPaths(files),
          message: text,
        }),
      );
      return { ...reply, message: text };
    },
    onSuccess: (reply) => {
      onCommitted({
        threadId: target.threadId,
        sha: reply.sha,
        short: reply.short,
        subject: reply.subject,
        message: reply.message,
      });
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: GIT_KEY });
      void client.invalidateQueries({ queryKey: CHANGES_KEY });
    },
  });
  if (!gitBridge()?.gitCommit || listed === 0) return null;
  const empty = message.trim() === "";
  const none = files.length === 0;
  const label =
    files.length === 0
      ? "Commit"
      : `Commit ${plural(files.length, "file", "files")}`;
  const hint = target.running
    ? "The agent is working in this chat. Commit when it finishes."
    : files.length < listed
      ? `${files.length.toLocaleString("en-US")} of ${plural(listed, "file", "files")} ticked.`
      : scope === "chat"
        ? "Only the files this chat changed."
        : "Every changed file in the folder.";
  return (
    <form
      className={cn(
        "sticky bottom-0 z-[2] mt-auto flex flex-col gap-2 border-t border-border bg-background py-3",
        PANEL_X,
      )}
      aria-label="Commit these files"
      onSubmit={(event) => {
        event.preventDefault();
        if (!empty && !none && !target.running && !commit.isPending)
          commit.mutate();
      }}
    >
      <textarea
        aria-label="Commit message"
        value={message}
        rows={Math.min(4, Math.max(2, message.split("\n").length))}
        placeholder="What this commit does"
        onChange={(event) => onMessage(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
        className={cn(
          "w-full resize-none rounded-md border border-input bg-text-primary/[0.03] px-2.5 py-1.5 text-xs leading-5 text-text-primary placeholder:text-text-tertiary",
          KM_FOCUS,
        )}
      />
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-2xs text-text-tertiary">
          {hint}
        </p>
        <button
          type="submit"
          disabled={empty || none || target.running || commit.isPending}
          title={
            target.running
              ? "The agent is still answering in this chat"
              : none
                ? "Tick the files to commit"
                : empty
                  ? "Write a commit message first"
                  : "Commit (⌘ Enter)"
          }
          className={PANEL_PRIMARY}
        >
          <GitCommitHorizontal aria-hidden strokeWidth={1.75} />
          {commit.isPending ? "Committing…" : label}
        </button>
      </div>
      {commit.isError && (
        <p role="alert" className="text-xs leading-5 text-status-danger">
          {errorText(commit.error, "Git did not commit.")}
        </p>
      )}
    </form>
  );
}
