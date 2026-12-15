/**
 * The Changes tab: every file the agent changed in the chat's folder and not
 * committed yet, as git sees it, and git for the person around them.
 *
 * Top to bottom:
 * - The branch bar (`git-actions.tsx`): the branch, ahead and behind, Push and
 *   Pull request; the commit made here with its Undo under it.
 * - When the chat has comments on diff lines, their bar: how many, and
 *   "Send to <agent>" that puts them in the chat's box as one message.
 * - When the chat's own edits are known, a segmented switch: this chat's
 *   changes or the whole folder's, so a folder several chats share does not
 *   bury this one's work.
 * - The list's head: a tick for every file, the count, the lines added and
 *   removed. Each file is a 32px row: a tick (the commit takes exactly the
 *   ticked files), the path with the folder quieter than the name, a marker
 *   when a live rule matches it, its counts and its status letter. A click
 *   opens its diff underneath; the open row stays pinned while the diff scrolls.
 * - The commit box at the foot, with the tab's one primary action.
 */
import { useState } from "react";

import { AnimatePresence, motion } from "framer-motion";
import { ChevronsDownUp, FileDiff, ShieldAlert } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

import {
  type BrokenRule,
  type ChangedFile,
  type ChangesScope,
  type ChangesView,
  type ScopedFiles,
  skipReason,
  splitPath,
  statusWord,
  totalsOf,
} from "./changes-model";
import { CommentsBar } from "./diff-comment-parts";
import { DiffView, RuleLine } from "./diff-view";
import {
  CommitBox,
  GitBar,
  gitBridge,
  type GitTarget,
  type MadeCommit,
  suggestCommitMessage,
  TICK,
} from "./git-actions";
import { FADE } from "./motion";
import {
  PANEL_ACTION,
  PANEL_X,
  PanelEmpty,
  PanelNote,
  PanelSkeleton,
} from "./panel-frame";

/** A file's status as one letter, as editors show it; colour only where it means something. */
function statusLetter(file: ChangedFile): { letter: string; tone: string } {
  if (file.untracked) return { letter: "U", tone: "text-status-success" };
  if (file.status === "added")
    return { letter: "A", tone: "text-status-success" };
  if (file.status === "deleted")
    return { letter: "D", tone: "text-status-danger" };
  if (file.status === "renamed")
    return { letter: "R", tone: "text-text-tertiary" };
  return { letter: "M", tone: "text-text-tertiary" };
}

/** A pinned row needs a solid fill: the window colour with 4% of the text colour. */
const ROW_LIT =
  "bg-[color-mix(in_srgb,hsl(var(--text-primary))_4%,hsl(var(--background)))]";
const ROW_LIT_HOVER =
  "hover:bg-[color-mix(in_srgb,hsl(var(--text-primary))_4%,hsl(var(--background)))]";

/** "+12 −4", each side in its own colour; a side with nothing is left out. */
export function LineCounts({
  additions,
  deletions,
  className,
}: {
  additions: number;
  deletions: number;
  className?: string;
}): React.ReactElement | null {
  if (additions === 0 && deletions === 0) return null;
  return (
    <span
      className={cn(
        "flex flex-none items-baseline gap-1.5 font-mono text-2xs tabular-nums",
        className,
      )}
    >
      {additions > 0 && (
        <span className="text-status-success">
          <span className="sr-only">{additions} lines added</span>
          <span aria-hidden>+{additions.toLocaleString("en-US")}</span>
        </span>
      )}
      {deletions > 0 && (
        <span className="text-status-danger">
          <span className="sr-only">{deletions} lines removed</span>
          <span aria-hidden>
            {"−"}
            {deletions.toLocaleString("en-US")}
          </span>
        </span>
      )}
    </span>
  );
}

function FileRow({
  file,
  open,
  onToggle,
  broken,
  root,
  ticked,
  onTick,
  chatId,
}: {
  file: ChangedFile;
  open: boolean;
  onToggle: () => void;
  /** The live rules this change breaks; absent when none. */
  broken?: readonly BrokenRule[];
  /** The repo's top folder, so the diff can open the file in your editor. */
  root?: string;
  /** Whether the commit takes it; absent when there is no commit box. */
  ticked?: boolean;
  onTick?: (on: boolean) => void;
  /** The chat whose comments the diff shows and takes; absent, no comments. */
  chatId?: string;
}): React.ReactElement {
  const { folder, name } = splitPath(file.path);
  const mark = statusLetter(file);
  const reason = skipReason(file);
  return (
    <div className="border-b border-border/50">
      <div
        className={cn(
          "sticky top-0 z-[1] flex h-8 items-center gap-2.5 bg-background text-xs transition-colors duration-press",
          PANEL_X,
          open ? ROW_LIT : ROW_LIT_HOVER,
        )}
      >
        {onTick && (
          <Checkbox
            checked={ticked}
            onCheckedChange={(checked) => onTick(checked === true)}
            aria-label={`Commit ${file.path}`}
            className={TICK}
          />
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          title={`${statusWord(file)}: ${file.path}${broken ? `\nBreaks a rule: ${broken.map((rule) => rule.text).join("; ")}` : ""}`}
          data-file={file.path}
          data-broken={broken ? "" : undefined}
          className={cn(
            "flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm text-left",
            KM_FOCUS,
          )}
        >
          <span className="sr-only">{statusWord(file)}:</span>
          <span className="flex min-w-0 flex-1 items-baseline">
            {folder && (
              <span className="min-w-0 shrink truncate text-text-tertiary">
                {folder}
              </span>
            )}
            <span
              className={cn(
                "max-w-full flex-none truncate font-medium",
                file.status === "deleted"
                  ? "text-text-secondary line-through decoration-text-tertiary/60"
                  : "text-text-primary",
              )}
            >
              {name}
            </span>
          </span>
          {broken && (
            <>
              <ShieldAlert
                aria-hidden
                strokeWidth={1.75}
                className="size-3.5 flex-none text-status-warning"
              />
              <span className="sr-only">Breaks a rule.</span>
            </>
          )}
          <LineCounts additions={file.additions} deletions={file.deletions} />
          <span
            aria-hidden
            className={cn(
              "w-3 flex-none text-center font-mono text-2xs font-medium",
              mark.tone,
            )}
          >
            {mark.letter}
          </span>
        </button>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="diff"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0 } }}
            transition={FADE}
            className="border-t border-border/50"
          >
            {file.status === "renamed" && file.oldPath && (
              <p className={cn("pt-2 text-xs text-text-tertiary", PANEL_X)}>
                Renamed from{" "}
                <span className="font-mono text-text-secondary">
                  {file.oldPath}
                </span>
              </p>
            )}
            {reason ? (
              <>
                <p className={cn("py-2.5 text-xs text-text-tertiary", PANEL_X)}>
                  {reason}
                </p>
                {broken?.map((rule) => (
                  <RuleLine key={rule.ruleId} rule={rule} />
                ))}
              </>
            ) : (
              file.patch && (
                <DiffView
                  patch={file.patch}
                  cut={file.cut}
                  rules={broken}
                  comments={
                    chatId
                      ? { chatId, path: file.path, strays: true }
                      : undefined
                  }
                  openPath={
                    root && file.status !== "deleted"
                      ? `${root.replace(/\/+$/, "")}/${file.path}`
                      : undefined
                  }
                />
              )
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export interface ChangesPanelProps {
  /** Why changes cannot be read here; the panel says it and nothing else. */
  blocked: string | null;
  view: ChangesView | null;
  /** The files listed and the scope in force, from `scopedFiles`; null until there are files. */
  scoped?: ScopedFiles | null;
  /** Picks this chat's changes or the whole folder's. */
  onScope?: (scope: ChangesScope) => void;
  error: string | null;
  loading: boolean;
  onRetry: () => void;
  retrying: boolean;
  /** The chat the git actions (branch bar, ticks, commit box) are for; absent, they do not show. */
  git?: GitTarget;
  /** Comments on diff lines and sending them to the agent; absent, the diffs take none. */
  review?: DiffReview;
}

/** What commenting on the diffs needs: the chat, its agent's name, and its box. */
export interface DiffReview {
  chatId: string;
  /** "Claude Code": the bar's "Send to Claude Code". */
  agent: string;
  /** Puts words in the chat's box (never sends); false when the box is locked. */
  onSend?: (text: string) => boolean;
}

export function ChangesPanel({
  blocked,
  view,
  scoped = null,
  onScope,
  error,
  loading,
  onRetry,
  retrying,
  git,
  review,
}: ChangesPanelProps): React.ReactElement {
  // The commit made from the box, and the message being written, for one chat at a time.
  const [committed, setCommitted] = useState<MadeCommit | null>(null);
  const [draft, setDraft] = useState<{ threadId: string; text: string } | null>(
    null,
  );
  // The files left out of the next commit, for one chat. A file not seen
  // before starts ticked, so new work is never left out by accident.
  const [unticked, setUnticked] = useState<{
    threadId: string;
    paths: ReadonlySet<string>;
  } | null>(null);
  const gitBar = git ? (
    <GitBar
      target={git}
      committed={committed}
      onUndone={(commit) => {
        setCommitted(null);
        setDraft({ threadId: commit.threadId, text: commit.message });
      }}
    />
  ) : null;
  const commentBar = review ? (
    <CommentsBar
      chatId={review.chatId}
      agent={review.agent}
      files={view?.kind === "files" ? view.files : []}
      onSend={review.onSend}
    />
  ) : null;
  if (blocked)
    return (
      <PanelEmpty icon={FileDiff} title="Changes are not available">
        {blocked}
      </PanelEmpty>
    );
  if (error && !view) {
    return (
      <PanelEmpty
        icon={FileDiff}
        title="Harbor could not read the changes"
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={onRetry}
            disabled={retrying}
            className="h-7 text-xs"
          >
            {retrying ? "Trying again" : "Try again"}
          </Button>
        }
      >
        {error}
      </PanelEmpty>
    );
  }
  if (!view) {
    return loading ? (
      <PanelSkeleton label="Reading the changes" />
    ) : (
      <PanelEmpty icon={FileDiff} title="No changes read yet" />
    );
  }
  if (view.kind === "not-a-repo") {
    return (
      <PanelEmpty icon={FileDiff} title="This folder is not tracked by git">
        Harbor reads changes with git, so it cannot show what the agent changed
        here.
      </PanelEmpty>
    );
  }
  if (view.kind === "clean") {
    return (
      <>
        {gitBar}
        {commentBar}
        <PanelEmpty icon={FileDiff} title="Nothing changed yet">
          Every file in this folder matches the last commit
          {view.branch ? ` on ${view.branch}` : ""}. When the agent edits files,
          they show up here.
        </PanelEmpty>
      </>
    );
  }
  const shown = scoped ?? { scope: "all", files: view.files, mine: null };
  const message =
    git && draft?.threadId === git.threadId
      ? draft.text
      : suggestCommitMessage(git?.firstPrompt ?? null);
  const off =
    git && unticked?.threadId === git.threadId ? unticked.paths : null;
  const picked = off
    ? shown.files.filter((file) => !off.has(file.path))
    : shown.files;
  // The ticks mean something only where this copy of the app can commit.
  const canCommit = git !== undefined && Boolean(gitBridge()?.gitCommit);
  const setTicks = (paths: readonly string[], on: boolean): void => {
    if (!git) return;
    const next = new Set(off ?? []);
    for (const path of paths) {
      if (on) next.delete(path);
      else next.add(path);
    }
    setUnticked({ threadId: git.threadId, paths: next });
  };
  return (
    <>
      {gitBar}
      {commentBar}
      <FileList
        key={shown.scope}
        chatId={review?.chatId}
        view={view}
        shown={shown}
        onScope={onScope}
        branch={gitBar === null ? view.branch : null}
        ticks={
          canCommit
            ? {
                isTicked: (path) => !off?.has(path),
                set: setTicks,
                count: picked.length,
              }
            : undefined
        }
      />
      {git && (
        <CommitBox
          target={git}
          files={picked}
          listed={shown.files.length}
          scope={shown.scope}
          message={message}
          onMessage={(text) => setDraft({ threadId: git.threadId, text })}
          onCommitted={(commit) => {
            setCommitted(commit);
            setDraft({ threadId: commit.threadId, text: "" });
            setUnticked(null);
          }}
        />
      )}
    </>
  );
}

const SCOPE_WORDS: Record<ChangesScope, string> = {
  chat: "This chat",
  all: "Whole folder",
};

/** This chat's changes or the whole folder's: a segmented control on a bordered track. */
function ScopeSwitch({
  shown,
  all,
  onScope,
}: {
  shown: ScopedFiles;
  all: number;
  onScope: (scope: ChangesScope) => void;
}): React.ReactElement {
  const counts: Record<ChangesScope, number> = {
    chat: shown.mine?.length ?? 0,
    all,
  };
  return (
    <div
      role="group"
      aria-label="Which changes"
      className="flex h-7 w-fit flex-none items-center gap-0.5 rounded-md border border-border p-0.5"
    >
      {(["chat", "all"] as const).map((scope) => {
        const on = shown.scope === scope;
        return (
          <button
            key={scope}
            type="button"
            aria-pressed={on}
            onClick={() => onScope(scope)}
            className={cn(
              "flex h-full items-center gap-1.5 rounded px-2 text-xs transition-colors duration-press",
              on
                ? "bg-neutral-200 font-medium text-text-primary"
                : "text-text-tertiary hover:text-text-secondary",
              KM_FOCUS,
            )}
          >
            {SCOPE_WORDS[scope]}
            <span className="font-normal tabular-nums text-text-tertiary">
              {counts[scope].toLocaleString("en-US")}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The list's ticks: which files the commit takes. */
interface Ticks {
  isTicked: (path: string) => boolean;
  set: (paths: readonly string[], on: boolean) => void;
  /** How many of the listed files are ticked. */
  count: number;
}

function FileList({
  view,
  shown,
  onScope,
  branch = null,
  ticks,
  chatId,
}: {
  view: Extract<ChangesView, { kind: "files" }>;
  shown: ScopedFiles;
  onScope?: (scope: ChangesScope) => void;
  /** The branch, said in the list's head when no branch bar above says it. */
  branch?: string | null;
  /** Absent when there is no commit to tick files for. */
  ticks?: Ticks;
  /** The chat whose comments the diffs show and take. */
  chatId?: string;
}): React.ReactElement {
  const { files } = shown;
  const totals = totalsOf(files);
  // One file opens by itself; with more, the list comes first.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() =>
    files.length === 1 ? new Set([files[0]?.path ?? ""]) : new Set(),
  );
  const toggle = (path: string): void => {
    setOpened((now) => {
      const next = new Set(now);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  const anyOpen = files.some((file) => opened.has(file.path));
  const switchable = shown.mine !== null && onScope !== undefined;
  // Said only when a file listed here lost part of its diff to the cap.
  const capped =
    files.some((file) => file.cut || file.skipped === "limit") ||
    (shown.scope === "all" && view.truncated);
  const allTicked = ticks !== undefined && ticks.count === files.length;
  const headWords =
    ticks && ticks.count < files.length
      ? `${ticks.count.toLocaleString("en-US")} of ${files.length.toLocaleString("en-US")} ticked`
      : files.length === 1
        ? "1 file changed"
        : `${files.length.toLocaleString("en-US")} files changed`;
  return (
    <div className="flex flex-col">
      {switchable && (
        <div className={cn("flex h-11 items-center gap-2", PANEL_X)}>
          <ScopeSwitch
            shown={shown}
            all={view.files.length}
            onScope={onScope}
          />
        </div>
      )}
      {files.length === 0 ? (
        <PanelNote className="py-3">
          Nothing this chat changed is uncommitted here. The whole folder has{" "}
          {view.files.length === 1
            ? "1 changed file"
            : `${view.files.length.toLocaleString("en-US")} changed files`}
          .
        </PanelNote>
      ) : (
        <>
          <div
            className={cn(
              "flex h-8 items-center gap-2.5 border-b border-border text-xs",
              PANEL_X,
            )}
          >
            {ticks && (
              <Checkbox
                checked={allTicked}
                onCheckedChange={(checked) =>
                  ticks.set(
                    files.map((file) => file.path),
                    checked === true,
                  )
                }
                aria-label={allTicked ? "Untick every file" : "Tick every file"}
                className={TICK}
              />
            )}
            <span className="min-w-0 truncate font-medium text-text-secondary">
              {headWords}
            </span>
            {branch && (
              <span className="min-w-0 truncate text-text-tertiary">
                on <span className="font-mono text-2xs">{branch}</span>
              </span>
            )}
            <span className="sr-only">
              {shown.scope === "chat"
                ? "By this chat, not committed yet."
                : "Not committed yet."}
            </span>
            <LineCounts
              additions={totals.additions}
              deletions={totals.deletions}
              className="ml-auto"
            />
            {anyOpen && (
              <button
                type="button"
                aria-label="Close every diff"
                title="Close every diff"
                onClick={() => setOpened(new Set())}
                className={cn(PANEL_ACTION, "-mr-1 px-1 text-text-tertiary")}
              >
                <ChevronsDownUp aria-hidden />
              </button>
            )}
          </div>
          {files.map((file) => (
            <FileRow
              key={file.path}
              file={file}
              open={opened.has(file.path)}
              onToggle={() => toggle(file.path)}
              broken={view.broken.get(file.path)}
              root={view.root}
              ticked={ticks?.isTicked(file.path)}
              onTick={ticks ? (on) => ticks.set([file.path], on) : undefined}
              chatId={chatId}
            />
          ))}
        </>
      )}
      {capped && (
        <PanelNote className="py-3">
          Some diffs here are cut to keep the panel fast (200 KB in all). Your
          editor and git have the whole change.
        </PanelNote>
      )}
    </div>
  );
}
