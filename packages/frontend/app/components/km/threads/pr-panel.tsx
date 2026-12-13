/**
 * The PR tab: the pull requests this chat worked on (opened, merged, checked,
 * from any folder or branch), then the ones on GitHub for the chat's branch,
 * and their CI checks, so the person sees at a glance whether CI is green, what failed and
 * why, and can hand a failure to the agent. Each pull request is a header row
 * (state, number and title, review, a link out), a one-line summary of its
 * checks, the failing ones first (each opens to the end of its log, with
 * "Send to chat"), then the running ones, then the passing ones folded into
 * one row. The desktop app reads GitHub with `gh`
 * (`packages/desktop/src/thread-prs.ts`). Its one write is the Merge button,
 * shown only on an open pull request GitHub can merge with every check green,
 * and run only after the person confirms.
 */
import { useEffect, useRef, useState } from "react";

import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import {
  Check,
  ChevronRight,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  MessageSquarePlus,
  RotateCw,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { KM_FOCUS } from "@/components/km/parts";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import type { ThreadPr } from "./model";
import { FADE, ROW_SPRING } from "./motion";
import {
  PANEL_ACTION,
  PANEL_BUTTON,
  PANEL_X,
  PanelBar,
  ROW,
  ROW_HOVER,
  PanelSkeleton,
} from "./panel-frame";
import {
  BLOCKED_WORDS,
  canMerge,
  cannotReadPrs,
  chatPrsLeftOut,
  checkDuration,
  type CheckGroups,
  didWords,
  failureMessage,
  groupChecks,
  type PrCheck,
  type PrChecksReply,
  type PrEntry,
  prBridge,
  prEntries,
  prHeading,
  type PullRequestReply,
  type PullRequestState,
  type PullRequestSummary,
  reviewWords,
  STATE_WORDS,
  summaryLine,
  type ThreadPrsReply,
  trackedEntries,
} from "./pr-model";

export const PRS_KEY = ["km", "threads", "prs"] as const;
export const CHECKS_KEY = ["km", "threads", "pr-checks"] as const;
export const PR_KEY = ["km", "threads", "pr"] as const;

/** Checks are read this often while one runs and the tab is open. */
export const FAST_MS = 15_000;
/** And this often otherwise. */
export const SLOW_MS = 60_000;

const ICON_BUTTON = cn(
  "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
  KM_FOCUS,
);

/** A check row on the frame's 32px row, its text on the panel's 16px line. */
const ROW_TEXT = cn(ROW, "h-8 text-xs");

function hasRunning(reply: PrChecksReply | undefined): boolean {
  return (
    reply?.ok === true && reply.checks.some((each) => each.bucket === "pending")
  );
}

type Listed = Extract<ThreadPrsReply, { state: "prs" }>;

function listedOf(reply: ThreadPrsReply | undefined): Listed | null {
  if (!reply || !reply.ok || reply.state !== "prs") return null;
  return reply as Listed;
}

export interface ThreadPrs {
  readonly prs: UseQueryResult<ThreadPrsReply>;
  /** The rows: the chat's own pull requests, then the branch's others. */
  readonly entries: readonly PrEntry[];
  /** A chat's pull request read by number, per row key; absent for a branch's own. */
  readonly own: ReadonlyMap<string, UseQueryResult<PullRequestReply>>;
  /** Checks per row key, for the rows `trackedEntries` picks. */
  readonly checks: ReadonlyMap<string, UseQueryResult<PrChecksReply>>;
  /** Failing checks across those pull requests, for the tab's label. */
  readonly failing: number;
  readonly refresh: () => void;
}

/** A row's summary: the branch list's, or the one read by number; null while unknown. */
export function summaryOf(
  entry: PrEntry,
  own: ReadonlyMap<string, UseQueryResult<PullRequestReply>>,
): PullRequestSummary | null {
  if (entry.listed) return entry.listed;
  const data = own.get(entry.key)?.data;
  return data?.ok ? data.pr : null;
}

/**
 * The pull requests this chat worked on (`chatPrs`, from the CLI), the branch's
 * own, and their checks. The lists are read every minute; checks every 15
 * seconds while one runs and the tab is open, every minute otherwise; all on
 * window focus. The side panel and the tab share the reads.
 */
export function useThreadPrs(
  cwd: string | null,
  open: boolean,
  chatPrs: readonly ThreadPr[] | null = null,
): ThreadPrs {
  const enabled = cannotReadPrs(cwd) === null;
  const folder = cwd ?? "";
  const prs = useQuery({
    queryKey: [...PRS_KEY, folder],
    queryFn: async () => {
      const read = prBridge()?.threadPullRequests;
      if (!read)
        throw new Error("This copy of the app cannot read pull requests.");
      return read({ cwd: folder });
    },
    enabled,
    refetchInterval: SLOW_MS,
    refetchOnWindowFocus: true,
    staleTime: 5_000,
    retry: false,
  });
  const listed = listedOf(prs.data);
  const entries = prEntries(chatPrs, listed);
  // The chat's own pull requests the branch list does not carry, read by number.
  const unlisted = entries.filter((entry) => !entry.listed);
  const canReadOne = Boolean(prBridge()?.threadPullRequest);
  const ownResults = useQueries({
    queries: unlisted.map((entry) => ({
      queryKey: [...PR_KEY, folder, entry.repo, entry.number],
      queryFn: async (): Promise<PullRequestReply> => {
        const read = prBridge()?.threadPullRequest;
        if (!read)
          throw new Error("This copy of the app cannot read pull requests.");
        return read({ cwd: folder, repo: entry.repo, number: entry.number });
      },
      enabled: enabled && canReadOne,
      refetchInterval: SLOW_MS,
      refetchOnWindowFocus: true,
      staleTime: 5_000,
      retry: false,
    })),
  });
  const own = new Map<string, UseQueryResult<PullRequestReply>>();
  unlisted.forEach((entry, at) => {
    const result = ownResults[at];
    if (result) own.set(entry.key, result);
  });
  const tracked = trackedEntries(entries, (entry) => summaryOf(entry, own));
  const results = useQueries({
    queries: tracked.map((entry) => ({
      queryKey: [...CHECKS_KEY, folder, entry.repo, entry.number],
      queryFn: async (): Promise<PrChecksReply> => {
        const read = prBridge()?.threadPrChecks;
        if (!read) throw new Error("This copy of the app cannot read checks.");
        return read({ cwd: folder, repo: entry.repo, number: entry.number });
      },
      enabled,
      refetchInterval: (query: { state: { data?: PrChecksReply } }) =>
        open && hasRunning(query.state.data) ? FAST_MS : SLOW_MS,
      refetchOnWindowFocus: true,
      staleTime: 5_000,
      retry: false,
    })),
  });
  const checks = new Map<string, UseQueryResult<PrChecksReply>>();
  tracked.forEach((entry, at) => {
    const result = results[at];
    if (result) checks.set(entry.key, result);
  });
  let failing = 0;
  for (const result of results) {
    if (result.data?.ok) {
      failing += result.data.checks.filter(
        (each) => each.bucket === "fail",
      ).length;
    }
  }
  const refresh = (): void => {
    void prs.refetch();
    for (const result of ownResults) void result.refetch();
    for (const result of results) void result.refetch();
  };
  return { prs, entries, own, checks, failing, refresh };
}

export function PrPanel({
  cwd,
  chatPrs = null,
  onSendToChat,
}: {
  /** The chat's folder. */
  cwd: string | null;
  /** The pull requests the chat worked on, from the CLI; null when unknown. */
  chatPrs?: readonly ThreadPr[] | null;
  /** Puts words in the chat's box; absent, "Send to chat" is not shown. */
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const blocked = cannotReadPrs(cwd);
  const { prs, entries, own, checks, refresh } = useThreadPrs(
    cwd,
    true,
    chatPrs,
  );
  const fetching =
    prs.isFetching ||
    [...own.values(), ...checks.values()].some((each) => each.isFetching);

  if (blocked) return <Line>{blocked}</Line>;
  const reply = prs.data;
  const mine = entries.some((entry) => entry.did.length > 0);
  // The chat's own pull requests show whatever the branch says, unless gh cannot run.
  const cannotAsk =
    reply?.ok === true &&
    (reply.state === "no-gh" || reply.state === "signed-out");
  if (!mine || cannotAsk) {
    if (prs.error instanceof Error && !prs.data) {
      return (
        <Line action={<TryAgain onClick={refresh} busy={fetching} />}>
          {prs.error.message}
        </Line>
      );
    }
    if (!reply) return <PanelSkeleton label="Reading pull requests" rows={3} />;
    if (!reply.ok) {
      return (
        <Line action={<TryAgain onClick={refresh} busy={fetching} />}>
          {reply.error}
        </Line>
      );
    }
    if (reply.state !== "prs") {
      return (
        <Line
          action={
            reply.state === "signed-out" ? (
              <TryAgain onClick={refresh} busy={fetching} label="Refresh" />
            ) : undefined
          }
        >
          {BLOCKED_WORDS[reply.state]}
        </Line>
      );
    }
    if (reply.prs.length === 0) {
      return (
        <NoPullRequest
          cwd={cwd ?? ""}
          branch={reply.branch}
          pushed={reply.pushed}
          onDefault={reply.onDefault}
        />
      );
    }
  }

  const listed = listedOf(reply);
  const heading = prHeading(
    entries,
    listed ? { head: listed.head, repo: listed.repo } : null,
    chatPrsLeftOut(chatPrs),
  );
  // The repo is named on a row only when it is not the branch's.
  const home = listed?.repo.toLowerCase() ?? null;
  const canReadOne = Boolean(prBridge()?.threadPullRequest);
  return (
    <div className="flex flex-col">
      <PanelBar
        actions={
          <button
            type="button"
            aria-label="Read the pull requests again"
            title="Read the pull requests again"
            onClick={refresh}
            disabled={fetching}
            className={PANEL_ACTION}
          >
            <RotateCw className={cn(fetching && "motion-safe:animate-spin")} />
          </button>
        }
      >
        <span className="flex-none font-medium text-text-primary">
          {heading.lead}
        </span>
        {heading.rest && (
          <span className="min-w-0 truncate text-text-tertiary">
            {heading.rest}
          </span>
        )}
      </PanelBar>
      <div className={cn("flex flex-col pt-2", PANEL_X)}>
        {entries.map((entry) => {
          const read = own.get(entry.key);
          const summary = summaryOf(entry, own);
          const note = summary
            ? null
            : !canReadOne
              ? "Restart Harbor to see this pull request's title and state."
              : read?.data && !read.data.ok
                ? read.data.error
                : read?.error instanceof Error
                  ? read.error.message
                  : "Reading the pull request";
          return (
            <PullRequestSection
              key={entry.key}
              cwd={cwd ?? ""}
              entry={entry}
              pr={summary}
              note={note}
              showRepo={home !== entry.repo.toLowerCase()}
              checks={checks.get(entry.key) ?? null}
              onSendToChat={onSendToChat}
            />
          );
        })}
      </div>
    </div>
  );
}

const STATE_ICONS: Record<PullRequestState, typeof GitPullRequest> = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
};

/**
 * GitHub's own state colours (Primer: open green, merged purple, closed red,
 * draft grey), so a pull request reads at a glance as it does on GitHub.
 */
const STATE_PILL: Record<PullRequestState, string> = {
  open: "bg-[#1f883d] dark:bg-[#238636]",
  draft: "bg-[#6e7781] dark:bg-[#6e7681]",
  merged: "bg-[#8250df] dark:bg-[#8957e5]",
  closed: "bg-[#cf222e] dark:bg-[#da3633]",
};
const STATE_INK: Record<PullRequestState, string> = {
  open: "text-[#1f883d] dark:text-[#3fb950]",
  draft: "text-[#6e7781] dark:text-[#8b949e]",
  merged: "text-[#8250df] dark:text-[#a371f7]",
  closed: "text-[#cf222e] dark:text-[#f85149]",
};

/** The state as GitHub shows it: a filled pill with its icon and word. */
function StatePill({ state }: { state: PullRequestState }): React.ReactElement {
  const Icon = STATE_ICONS[state];
  return (
    <span
      className={cn(
        "inline-flex h-5 flex-none items-center gap-1 rounded-full px-2 text-2xs font-medium text-white",
        STATE_PILL[state],
      )}
    >
      <Icon aria-hidden strokeWidth={2} className="size-3" />
      {STATE_WORDS[state]}
    </span>
  );
}

function PullRequestSection({
  cwd,
  entry,
  pr,
  note,
  showRepo,
  checks,
  onSendToChat,
}: {
  cwd: string;
  entry: PrEntry;
  /** Null while it is read by number, or when that failed (`note` says why). */
  pr: PullRequestSummary | null;
  note: string | null;
  /** Name the repo: it is not the branch's. */
  showRepo: boolean;
  /** Null for an older pull request whose checks are not read. */
  checks: UseQueryResult<PrChecksReply> | null;
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const Icon = pr ? STATE_ICONS[pr.state] : GitPullRequest;
  const review = pr ? reviewWords(pr.review) : null;
  const done = pr?.state === "merged" || pr?.state === "closed";
  const did = didWords(entry.did);
  const url = pr?.url || entry.url;
  const merge = useMergePr(cwd, entry.repo);
  // Kept while it runs whatever a re-read says; gone once merged, until the pill turns.
  const showMerge =
    merge.isPending || (!merge.isSuccess && canMerge(pr, checks?.data));
  return (
    <section
      aria-label={`Pull request #${entry.number}`}
      className="border-t border-border pb-2 pt-2 first:border-t-0 first:pt-0"
    >
      <div className="flex items-start gap-2.5 py-1">
        <Icon
          aria-hidden
          strokeWidth={1.75}
          className={cn(
            "mt-0.5 size-3.5 flex-none",
            pr ? STATE_INK[pr.state] : "text-text-secondary",
          )}
        />
        <div className="min-w-0 flex-1">
          <p
            className={cn(
              "truncate text-xs font-medium",
              done || !pr ? "text-text-secondary" : "text-text-primary",
            )}
            title={pr?.title ?? note ?? undefined}
          >
            <span className="tabular-nums text-text-tertiary">
              #{entry.number}
            </span>{" "}
            {pr ? pr.title : showRepo ? `on ${entry.repo}` : null}
          </p>
          {pr ? (
            <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs leading-5 text-text-tertiary">
              <StatePill state={pr.state} />
              <span className="min-w-0 truncate">
                {review && !done && (
                  <>
                    <span
                      className={cn(
                        pr.review === "changes" && "text-status-warning",
                      )}
                    >
                      {review}
                    </span>
                  </>
                )}
                {pr.base && (
                  <>
                    {review && !done ? ", into " : "into "}
                    <span className="font-mono text-2xs">{pr.base}</span>
                  </>
                )}
                {showRepo && `, on ${entry.repo}`}
              </span>
            </p>
          ) : (
            note && (
              <p className="text-xs leading-5 text-text-tertiary">{note}</p>
            )
          )}
          {did && (
            <p className="truncate text-xs leading-5 text-text-tertiary">
              {did}
            </p>
          )}
        </div>
        {showMerge && pr && (
          <MergeButton
            pr={pr}
            pending={merge.isPending}
            onConfirm={() => merge.mutate(pr)}
          />
        )}
        {url && (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open #${entry.number} on GitHub`}
            title="Open on GitHub"
            className={cn(
              "flex items-center justify-center hover:bg-accent",
              ICON_BUTTON,
            )}
          >
            <ExternalLink aria-hidden />
          </a>
        )}
      </div>
      {merge.error instanceof Error && (
        <p
          role="alert"
          className="pb-1 pl-6 text-xs leading-5 text-status-danger"
        >
          {merge.error.message}
        </p>
      )}
      {checks && (
        <ChecksList
          cwd={cwd}
          pr={pr ?? { number: entry.number, title: `on ${entry.repo}` }}
          query={checks}
          onSendToChat={onSendToChat}
        />
      )}
    </section>
  );
}

/** GitHub's merge green (Primer), filled, with a white label. */
const MERGE_GREEN =
  "bg-[#1f883d] text-white hover:bg-[#1a7f37] dark:bg-[#238636] dark:hover:bg-[#2ea043]";

/**
 * Merge a pull request through the desktop app (`threadMergePullRequest`),
 * then read the tab again so its pill turns Merged, with a toast. A refusal
 * comes back as the mutation's error, in the desktop app's words.
 */
function useMergePr(
  cwd: string,
  repo: string,
): UseMutationResult<void, Error, PullRequestSummary> {
  const queryClient = useQueryClient();
  return useMutation<void, Error, PullRequestSummary>({
    mutationFn: async (pr) => {
      const merge = prBridge()?.threadMergePullRequest;
      if (!merge) {
        throw new Error(
          "Harbor could not merge from here: this copy of the app was opened before the Merge button. Restart Harbor, then try again.",
        );
      }
      if (!pr.headSha) {
        throw new Error(
          `Harbor did not merge #${pr.number}: it does not know which commit you saw. Refresh, then merge again.`,
        );
      }
      const reply = await merge({
        cwd,
        repo,
        number: pr.number,
        head: pr.headSha,
      });
      if (!reply.ok) throw new Error(reply.error);
    },
    onSuccess: async (_done, pr) => {
      toast.success(`Merged #${pr.number} into ${pr.base || "its base"}`);
      await Promise.all(
        [PRS_KEY, PR_KEY, CHECKS_KEY].map((key) =>
          queryClient.invalidateQueries({ queryKey: [...key, cwd] }),
        ),
      );
    },
  });
}

/** The green Merge button and its confirm: Enter merges, Esc cancels. */
function MergeButton({
  pr,
  pending,
  onConfirm,
}: {
  pr: PullRequestSummary;
  pending: boolean;
  onConfirm: () => void;
}): React.ReactElement {
  const [confirming, setConfirming] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const base = pr.base || "its base";
  return (
    <>
      <Button
        type="button"
        size="sm"
        disabled={pending}
        aria-label={pending ? `Merging #${pr.number}` : `Merge #${pr.number}`}
        onClick={() => setConfirming(true)}
        className={cn("flex-none", MERGE_GREEN)}
      >
        {pending ? (
          <Loader2 aria-hidden className="motion-safe:animate-spin" />
        ) : (
          <GitMerge aria-hidden strokeWidth={2} />
        )}
        {pending ? "Merging..." : "Merge"}
      </Button>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent
          className="focus-visible:outline-none"
          onOpenAutoFocus={(event) => {
            // Focus Merge, so Enter confirms; Esc still cancels.
            event.preventDefault();
            confirmRef.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="break-words">
              Merge #{pr.number} into {base}?
            </AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {pr.title}
            </AlertDialogDescription>
            <p className="text-sm text-muted-foreground">
              This may deploy, if {base} deploys.
            </p>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              ref={confirmRef}
              type="button"
              className={MERGE_GREEN}
              onClick={() => {
                setConfirming(false);
                onConfirm();
              }}
            >
              Merge
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ChecksList({
  cwd,
  pr,
  query,
  onSendToChat,
}: {
  cwd: string;
  pr: Pick<PullRequestSummary, "number" | "title">;
  query: UseQueryResult<PrChecksReply>;
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const now = useNow(hasRunning(query.data));
  const [openFail, setOpenFail] = useState<ReadonlySet<string>>(new Set());
  const [passOpen, setPassOpen] = useState(false);
  const reply = query.data;
  if (!reply) {
    return (
      <p className="pl-6 pt-1 text-xs text-text-tertiary">
        {query.error instanceof Error
          ? query.error.message
          : "Reading the checks"}
      </p>
    );
  }
  if (!reply.ok) {
    return (
      <p className="pl-6 pt-1 text-xs leading-5 text-text-tertiary">
        {reply.error}
      </p>
    );
  }
  const groups = groupChecks(reply.checks);
  const folded = [...groups.passing, ...groups.quiet];
  const toggle = (key: string): void => {
    setOpenFail((now) => {
      const next = new Set(now);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  return (
    <div className="flex flex-col pt-1.5">
      <Summary groups={groups} />
      {groups.failing.map((check) => {
        const key = `${check.workflow}/${check.name}/${check.link}`;
        const opened = openFail.has(key);
        return (
          <div key={key}>
            <CheckRow
              check={check}
              now={now}
              expanded={opened}
              onToggle={() => toggle(key)}
            />
            <AnimatePresence initial={false}>
              {opened && (
                <motion.div
                  key="log"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0, transition: { duration: 0 } }}
                  transition={FADE}
                >
                  <FailedLog
                    cwd={cwd}
                    pr={pr}
                    check={check}
                    onSendToChat={onSendToChat}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        );
      })}
      {groups.running.map((check) => (
        <CheckRow
          key={`${check.workflow}/${check.name}/${check.link}`}
          check={check}
          now={now}
        />
      ))}
      {folded.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={passOpen}
            onClick={() => setPassOpen((on) => !on)}
            className={cn(
              ROW_TEXT,
              ROW_HOVER,
              "text-left text-text-secondary hover:text-text-primary",
              KM_FOCUS,
            )}
          >
            <span className="flex size-3.5 flex-none items-center justify-center">
              <Check
                aria-hidden
                strokeWidth={2}
                className="size-3 text-status-success"
              />
            </span>
            <span className="min-w-0 flex-1 truncate">
              {foldedWords(groups)}
            </span>
            <Chevron open={passOpen} />
          </button>
          {passOpen &&
            folded.map((check) => (
              <CheckRow
                key={`${check.workflow}/${check.name}/${check.link}`}
                check={check}
                now={now}
                indent
              />
            ))}
        </>
      )}
    </div>
  );
}

function foldedWords(groups: CheckGroups): string {
  const parts: string[] = [];
  if (groups.passing.length > 0)
    parts.push(`${groups.passing.length.toLocaleString("en-US")} passing`);
  if (groups.quiet.length > 0)
    parts.push(
      `${groups.quiet.length.toLocaleString("en-US")} skipped or cancelled`,
    );
  return parts.join(", ");
}

/** The checks in one line; the words say the worst of them, red when one fails. */
function Summary({ groups }: { groups: CheckGroups }): React.ReactElement {
  return (
    <p
      aria-live="polite"
      className={cn(
        "flex h-7 items-center text-xs",
        groups.failing.length > 0
          ? "text-status-danger"
          : "text-text-secondary",
      )}
    >
      <span className="min-w-0 truncate">{summaryLine(groups)}</span>
    </p>
  );
}

function CheckRow({
  check,
  now,
  expanded,
  onToggle,
  indent = false,
}: {
  check: PrCheck;
  now: number;
  /** A failed check opens to its log; others do not open. */
  expanded?: boolean;
  onToggle?: () => void;
  indent?: boolean;
}): React.ReactElement {
  const took = checkDuration(check, now);
  const queued = check.bucket === "pending" && took === null;
  const mark =
    check.bucket === "fail" ? (
      <X aria-hidden strokeWidth={2.25} className="size-3 text-status-danger" />
    ) : check.bucket === "pending" ? (
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-status-warning motion-safe:animate-pulse"
      />
    ) : check.bucket === "pass" ? (
      <Check
        aria-hidden
        strokeWidth={2}
        className="size-3 text-status-success"
      />
    ) : (
      <span aria-hidden className="h-px w-2 bg-text-tertiary" />
    );
  const words = (
    <>
      <span className="flex size-3.5 flex-none items-center justify-center">
        {mark}
      </span>
      <span
        className={cn(
          "max-w-[60%] flex-none truncate",
          check.bucket === "fail"
            ? "font-medium text-text-primary"
            : "text-text-secondary",
        )}
        title={check.name}
      >
        {check.name}
      </span>
      {check.workflow && (
        <span className="min-w-0 flex-1 truncate text-text-tertiary">
          {check.workflow}
        </span>
      )}
      {!check.workflow && <span className="flex-1" />}
      <span className="flex-none tabular-nums text-text-tertiary">
        {queued
          ? "Queued"
          : check.bucket === "skipping"
            ? "Skipped"
            : check.bucket === "cancel"
              ? "Cancelled"
              : took}
      </span>
    </>
  );
  const status =
    check.bucket === "fail"
      ? "failed"
      : check.bucket === "pending"
        ? "running"
        : check.bucket === "pass"
          ? "passed"
          : check.bucket === "skipping"
            ? "skipped"
            : "cancelled";
  return (
    <div
      data-bucket={check.bucket}
      className={cn("group/check flex items-center", indent && "pl-6")}
    >
      {onToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${check.name}, ${status}. ${expanded ? "Hide" : "Show"} the log`}
          onClick={onToggle}
          className={cn(
            ROW_TEXT,
            ROW_HOVER,
            "min-w-0 flex-1 text-left",
            KM_FOCUS,
          )}
        >
          {words}
          <Chevron open={expanded === true} />
        </button>
      ) : (
        <div
          className={cn(ROW_TEXT, "min-w-0 flex-1")}
          aria-label={`${check.name}, ${status}`}
        >
          {words}
          {check.link ? (
            <a
              href={check.link}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${check.name} on GitHub`}
              title="Open on GitHub"
              className={cn(
                "flex size-5 flex-none items-center justify-center rounded text-text-tertiary opacity-0 transition-opacity hover:text-text-primary focus-visible:opacity-100 group-hover/check:opacity-100 [&_svg]:size-3",
                KM_FOCUS,
              )}
            >
              <ExternalLink aria-hidden />
            </a>
          ) : (
            <span className="size-5 flex-none" />
          )}
        </div>
      )}
    </div>
  );
}

function Chevron({ open }: { open: boolean }): React.ReactElement {
  return (
    <motion.span
      aria-hidden
      animate={{ rotate: open ? 90 : 0 }}
      transition={ROW_SPRING}
      className="flex size-5 flex-none items-center justify-center text-text-tertiary"
    >
      <ChevronRight className="size-3" />
    </motion.span>
  );
}

/** The end of a failed check's log, read when it is opened, with Send to chat. */
function FailedLog({
  cwd,
  pr,
  check,
  onSendToChat,
}: {
  cwd: string;
  pr: Pick<PullRequestSummary, "number" | "title">;
  check: PrCheck;
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const log = useQuery({
    queryKey: ["km", "threads", "check-log", cwd, check.link],
    queryFn: async () => {
      const read = prBridge()?.threadCheckLog;
      if (!read) throw new Error("This copy of the app cannot read logs.");
      return read({ cwd, link: check.link });
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  // What became of "Send to chat": in the box, or refused because it is locked.
  const [sent, setSent] = useState<"added" | "locked" | null>(null);
  const reply = log.data;
  const failure =
    log.error instanceof Error
      ? log.error.message
      : reply && !reply.ok
        ? reply.error
        : null;
  return (
    <div className="flex flex-col gap-1.5 pb-2 pl-6 pt-0.5">
      {failure ? (
        <p className="text-xs leading-5 text-text-tertiary">{failure}</p>
      ) : (
        <pre
          aria-label={`The end of the log of ${check.name}`}
          className="quiet-scrollbar max-h-72 min-h-[2.5rem] overflow-auto whitespace-pre-wrap break-all rounded-md bg-text-primary/[0.04] px-2.5 py-2 font-mono text-2xs leading-[1.15rem] text-text-secondary"
        >
          {reply?.ok ? (
            <>
              {reply.cut && (
                <span className="block text-text-tertiary">
                  Earlier lines are on GitHub
                </span>
              )}
              {reply.lines.join("\n")}
            </>
          ) : (
            <span className="text-text-tertiary">Reading the log</span>
          )}
        </pre>
      )}
      <div className="flex items-center gap-1">
        {check.link && (
          <a
            href={check.link}
            target="_blank"
            rel="noreferrer"
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs text-text-tertiary hover:text-text-primary [&_svg]:size-3",
              KM_FOCUS,
            )}
          >
            <ExternalLink aria-hidden />
            Open on GitHub
          </a>
        )}
        <span className="flex-1" />
        {reply?.ok && onSendToChat && (
          <button
            type="button"
            onClick={() =>
              setSent(
                onSendToChat(failureMessage(pr, check, reply.lines, reply.cut))
                  ? "added"
                  : "locked",
              )
            }
            title={
              sent === "locked"
                ? "This chat's box is locked, so nothing was added. Open a chat you can write in and try again."
                : "Puts the failure and its log in the chat's box. Nothing is sent."
            }
            className={PANEL_ACTION}
          >
            <MessageSquarePlus aria-hidden />
            {sent === "added"
              ? "Added to the box"
              : sent === "locked"
                ? "Box is locked, not added"
                : "Send to chat"}
          </button>
        )}
      </div>
    </div>
  );
}

/** No pull request yet: offer GitHub's form when the branch is pushed, else say to push. */
function NoPullRequest({
  cwd,
  branch,
  pushed,
  onDefault,
}: {
  cwd: string;
  branch: string;
  pushed: boolean;
  onDefault: boolean;
}): React.ReactElement {
  const openPr = useMutation({
    mutationFn: async () => {
      const run = prBridge()?.gitOpenPullRequest;
      if (!run)
        throw new Error("This copy of the app cannot open a pull request.");
      const reply = await run({ cwd });
      if (!reply.ok) throw new Error(reply.error);
    },
  });
  if (onDefault) {
    return (
      <Line>
        This chat is on {branch}, the default branch. Pull requests come from
        other branches.
      </Line>
    );
  }
  if (!pushed) {
    return (
      <Line>
        No pull request for {branch} yet. Push the branch first, from the
        Changes tab.
      </Line>
    );
  }
  const canOpen = Boolean(prBridge()?.gitOpenPullRequest);
  return (
    <Line
      action={
        canOpen ? (
          <button
            type="button"
            onClick={() => openPr.mutate()}
            disabled={openPr.isPending}
            title="Opens GitHub's form in your browser. Nothing is created until you submit it there."
            className={PANEL_BUTTON}
          >
            <GitPullRequest aria-hidden strokeWidth={1.75} />
            {openPr.isPending ? "Opening" : "Open pull request"}
          </button>
        ) : undefined
      }
    >
      {openPr.error instanceof Error
        ? openPr.error.message
        : `No pull request for ${branch} yet.`}
    </Line>
  );
}

/** One calm line, with an optional action under it. */
function Line({
  children,
  action,
}: {
  children: React.ReactNode;
  action?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className={cn("flex flex-col items-start gap-2.5 py-6", PANEL_X)}>
      <p className="text-xs leading-5 text-text-tertiary">{children}</p>
      {action}
    </div>
  );
}

function TryAgain({
  onClick,
  busy,
  label = "Try again",
}: {
  onClick: () => void;
  busy: boolean;
  label?: string;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className={PANEL_BUTTON}
    >
      {busy ? "Reading" : label}
    </button>
  );
}

/** The time now, ticking every second while something runs, for running durations. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}
