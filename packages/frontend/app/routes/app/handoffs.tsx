/**
 * `/handoffs`: the handoffs your agents wrote.
 *
 * The agent writes the note; this page only reads it. A person types
 * `handoff` in their coding agent, the agent writes Goal / Done / Next and the
 * rest, and Harbor keeps it with the repo, branch and commit. `handoff pick` in
 * any agent loads it. The one thing this page changes is withdrawing a handoff
 * nobody has picked up yet.
 *
 * One row, one line, grouped by what became of the handoff, on the frame
 * every page shares (`page-frame.tsx`). A row opens its handoff in the pane
 * beside the list (`side-pane.tsx`), which `?id=` opens.
 */
import { useCallback } from "react";

import { ArrowRightLeft } from "lucide-react";
import { useSearchParams } from "react-router";

import { EmptyState } from "@/components/km/empty-state";
import { ListError } from "@/components/km/list-error";
import { SkeletonHead, SkeletonRows } from "@/components/km/list-skeleton";
import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  LIST_ROW_TITLE,
  ListGroupHead,
  ListHead,
  PAGE_GUTTER,
  PageScroll,
} from "@/components/km/page-frame";
import { usePageListKeys } from "@/components/km/page-list-keys";
import {
  PANE_ACTION,
  PaneBody,
  PaneFact,
  PaneFacts,
  PaneFooter,
  PaneSection,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import { SidePane, SidePaneLayout } from "@/components/km/side-pane";
import { Button } from "@/components/ui/button";
import {
  HANDOFFS_CAP,
  type HandoffRow,
  useCancelHandoff,
  useHandoffs,
} from "@/lib/api/handoffs";
import { cn } from "@/lib/utils";
import { vendorName } from "@/lib/utils/agent-vendor";
import {
  isOutsideReposOrigin,
  OUTSIDE_REPOS_LABEL,
} from "@/lib/utils/outside-repos";

import { HarborPage } from "./context/_components/harbor-page";

const TITLE = "Handoffs";

/**
 * The list's columns: the handoff, its project and when it was saved; on a
 * wide window also its branch, the agent that wrote it and who it is for.
 */
const HANDOFF_COLS =
  "grid-cols-[minmax(0,1fr)_120px_64px] lg:grid-cols-[minmax(0,1fr)_120px_160px_var(--ho-agent,104px)_var(--ho-for,104px)_64px]";

/** A column only a wide window has room for. */
const WIDE_ONLY = "hidden lg:block";

/** A row's quiet cell: one line, tertiary. */
const CELL = "min-w-0 truncate text-2xs text-text-tertiary";

export function meta(): { title: string }[] {
  return [{ title: "Handoffs · Harbor" }];
}

export type HandoffStatusKind = "waiting" | "expired" | "withdrawn" | "picked";

export interface HandoffStatus {
  kind: HandoffStatusKind;
  label: string;
}

/**
 * What became of a handoff. Picked up wins over everything, then withdrawn,
 * then whether the offer ran out. A pickup by someone named names them; a
 * pickup of your own note names the agent it went to.
 */
export function handoffStatus(row: HandoffRow, now: Date): HandoffStatus {
  if (row.pickedAt) {
    if (row.to) {
      return {
        kind: "picked",
        label: row.pickedByMe
          ? "Picked up by you"
          : `Picked up by ${row.to.name}`,
      };
    }
    return {
      kind: "picked",
      label: row.pickedVendor
        ? `Picked up in ${vendorName(row.pickedVendor)}`
        : "Picked up",
    };
  }
  if (row.cancelledAt) return { kind: "withdrawn", label: "Withdrawn" };
  if (new Date(row.offerUntil).getTime() <= now.getTime()) {
    return { kind: "expired", label: "Expired" };
  }
  return { kind: "waiting", label: "Waiting" };
}

/**
 * One small status mark per row, coloured by meaning and always beside its
 * word: amber waits on someone, green was picked up, grey is over.
 */
/** A status's badge: a tint for the two that matter, an outline for the rest. */
const STATUS_BADGE: Record<HandoffStatusKind, string> = {
  waiting: "bg-status-warning/15 text-status-warning",
  picked: "bg-status-success/15 text-status-success",
  expired: "border border-border text-text-tertiary",
  withdrawn: "border border-border text-text-tertiary",
};

/** The groups, in the order they are listed, and each one's header. */
const STATUS_GROUPS: readonly { kind: HandoffStatusKind; label: string }[] = [
  { kind: "waiting", label: "Waiting" },
  { kind: "picked", label: "Picked up" },
  { kind: "expired", label: "Expired" },
  { kind: "withdrawn", label: "Withdrawn" },
];

/** The repo's last path segment: `github.com/acme/harbor` reads `harbor`. */
export function repoShortName(repo: string): string {
  if (isOutsideReposOrigin(repo)) return OUTSIDE_REPOS_LABEL;
  const trimmed = repo
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const segments = trimmed.split(/[/:]/).filter(Boolean);
  return segments[segments.length - 1] ?? trimmed;
}

/** Time alone for today, "Yesterday", then the day and month. */
export function formatSaved(iso: string, now: Date): string {
  const saved = new Date(iso);
  if (saved.toDateString() === now.toDateString()) {
    return saved.toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (saved.toDateString() === yesterday.toDateString()) return "Yesterday";
  return saved.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
}

export interface NoteSection {
  /** Null for any text above the first `## ` heading. */
  heading: string | null;
  body: string;
}

/**
 * The agent's note as sections: each `## Heading` line opens one. Read as
 * text, never as HTML, so nothing in a note can draw markup.
 */
export function noteSections(note: string): NoteSection[] {
  const sections: NoteSection[] = [];
  let current: { heading: string | null; lines: string[] } = {
    heading: null,
    lines: [],
  };
  const flush = (): void => {
    const body = current.lines.join("\n").trim();
    if (body || current.heading) {
      sections.push({ heading: current.heading, body });
    }
  };
  for (const line of note.split("\n")) {
    const match = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      current = { heading: match[1], lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections.filter((section) => section.body.length > 0);
}

function StatusText({ status }: { status: HandoffStatus }): React.ReactElement {
  return (
    // A tinted word, never a dot (decided 2026-12-09).
    <span
      className={cn(
        "inline-flex h-5 min-w-0 max-w-full items-center self-start rounded-md px-1.5 text-xs font-medium",
        STATUS_BADGE[status.kind],
      )}
    >
      <span className="truncate">{status.label}</span>
    </span>
  );
}

/** One handoff, one line: the goal, then where it is, who it is for and when. */
function HandoffRowLine({
  row,
  now,
  open,
  onOpen,
}: {
  row: HandoffRow;
  now: Date;
  /** Its pane is open. */
  open: boolean;
  onOpen: (id: string) => void;
}): React.ReactElement {
  const status = handoffStatus(row, now);
  const quiet = status.kind === "expired" || status.kind === "withdrawn";
  return (
    <li>
      <button
        type="button"
        className={cn(
          LIST_GRID,
          HANDOFF_COLS,
          LIST_ROW,
          open && LIST_ROW_OPEN,
          "w-full cursor-pointer text-left",
        )}
        data-list-row=""
        aria-current={open ? "true" : undefined}
        onClick={() => onOpen(row.id)}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          {/* No dot: the row sits under its status's group head, which
              says it in words. */}
          <span className={cn(LIST_ROW_TITLE, quiet && "text-text-secondary")}>
            {row.goal}
          </span>
          {/* A pickup names who or where, which the group head cannot. */}
          {status.kind === "picked" ? (
            <span className="hidden shrink-0 text-xs text-text-tertiary md:inline">
              {status.label}
            </span>
          ) : null}
        </span>
        <span className={CELL} title={row.repo}>
          {repoShortName(row.repo)}
        </span>
        <span className={cn(CELL, WIDE_ONLY)} title={row.branch ?? undefined}>
          {row.branch ?? ""}
        </span>
        <span className={cn(CELL, WIDE_ONLY, "ho-col-agent")}>
          {agentWords(row)}
        </span>
        <span className={cn(CELL, WIDE_ONLY, "ho-col-for")}>
          {forWords(row)}
        </span>
        <span
          className={cn(CELL, "text-right tabular-nums")}
          title={new Date(row.createdAt).toLocaleString()}
        >
          {formatSaved(row.createdAt, now)}
        </span>
      </button>
    </li>
  );
}

/** The Agent column's words: who saved it. */
function agentWords(row: HandoffRow): string {
  return row.vendor ? vendorName(row.vendor) : "";
}

/** The For column's words: who it is for. */
function forWords(row: HandoffRow): string {
  return row.to ? `To ${row.to.name}` : "To you";
}

/** The one value every row has in a column, or null when they differ. */
function sameIn(
  rows: readonly HandoffRow[],
  words: (row: HandoffRow) => string,
): string | null {
  const [first] = rows;
  if (!first || rows.length < 2) return null;
  const value = words(first);
  return value && rows.every((row) => words(row) === value) ? value : null;
}

/** The columns the handoffs sort by, within each group. */
const HANDOFF_SORTS = [
  "goal",
  "project",
  "branch",
  "agent",
  "for",
  "saved",
] as const;

function HandoffsList({
  rows,
  openId,
  onOpen,
}: {
  rows: HandoffRow[];
  openId: string | null;
  onOpen: (id: string) => void;
}): React.ReactElement {
  const now = new Date();
  const { sort, onSort } = useListSort(HANDOFF_SORTS);
  const groups = STATUS_GROUPS.map((group) => ({
    ...group,
    rows: sortRows(
      rows.filter((row) => handoffStatus(row, now).kind === group.kind),
      sort,
      {
        goal: (row) => row.goal,
        project: (row) => repoShortName(row.repo),
        branch: (row) => row.branch,
        agent: (row) => (row.vendor ? vendorName(row.vendor) : null),
        for: (row) => (row.to ? row.to.name : "you"),
        saved: (row) => Date.parse(row.createdAt),
      },
    ),
  })).filter((group) => group.rows.length > 0);
  const head = { sort, onSort };
  // A column with the same words on every row is said once above the list,
  // and takes no room (2026-12-12: "Claude Code" and "To you" on every row).
  const oneAgent = sameIn(rows, agentWords);
  const oneFor = sameIn(rows, forWords);
  const shared = [
    oneAgent && `all saved by ${oneAgent}`,
    oneFor && `all ${oneFor.charAt(0).toLowerCase()}${oneFor.slice(1)}`,
  ].filter(Boolean);
  return (
    <div
      data-one-agent={oneAgent ? "" : undefined}
      data-one-for={oneFor ? "" : undefined}
      style={
        {
          ...(oneAgent ? { "--ho-agent": "0px" } : {}),
          ...(oneFor ? { "--ho-for": "0px" } : {}),
        } as React.CSSProperties
      }
      className="[&[data-one-agent]_.ho-col-agent]:invisible [&[data-one-for]_.ho-col-for]:invisible"
    >
      {shared.length > 0 && (
        <p className={cn("pb-1 pt-1 text-2xs text-text-tertiary", PAGE_GUTTER)}>
          {rows.length} handoffs · {shared.join(" · ")}
        </p>
      )}
      <ListHead cols={HANDOFF_COLS} sortable>
        <SortHead label="Handoff" col="goal" {...head} />
        <SortHead label="Project" col="project" {...head} />
        <SortHead label="Branch" col="branch" className={WIDE_ONLY} {...head} />
        <SortHead
          label="Agent"
          col="agent"
          className={cn(WIDE_ONLY, "ho-col-agent")}
          {...head}
        />
        <SortHead
          label="For"
          col="for"
          className={cn(WIDE_ONLY, "ho-col-for")}
          {...head}
        />
        <SortHead
          label="Saved"
          col="saved"
          first="desc"
          align="end"
          {...head}
        />
      </ListHead>
      {groups.map((group) => (
        <section key={group.kind} aria-label={group.label}>
          <ListGroupHead
            as="h2"
            label={group.label}
            count={group.rows.length}
          />
          <ul>
            {group.rows.map((row) => (
              <HandoffRowLine
                key={row.id}
                row={row}
                now={now}
                open={row.id === openId}
                onOpen={onOpen}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function HandoffsSkeleton(): React.ReactElement {
  return (
    <div role="status">
      <span className="sr-only">Reading handoffs…</span>
      <SkeletonHead cols={HANDOFF_COLS} />
      <SkeletonRows cols={HANDOFF_COLS} rows={6} />
    </div>
  );
}

function NoHandoffs(): React.ReactElement {
  return (
    <EmptyState
      icon={ArrowRightLeft}
      title="No handoffs yet"
      description={
        <>
          A handoff is a note your agent writes about where the work stands: the
          goal, what is done, what is next, and the project, branch and commit.
          Type <code className="font-mono text-xs">handoff</code> in any agent
          to save where you are, and pick it up later in any agent.
        </>
      }
    />
  );
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function HandoffPane({
  row,
  onClose,
}: {
  row: HandoffRow;
  onClose: () => void;
}): React.ReactElement {
  const cancel = useCancelHandoff();
  const status = handoffStatus(row, new Date());
  const canWithdraw = status.kind === "waiting";
  const dirty = row.gitState?.dirty ?? [];
  const unpushed = row.gitState?.unpushed ?? null;

  return (
    <SidePane
      label={row.goal}
      kind="Handoff"
      status={<StatusText status={status} />}
      onClose={onClose}
    >
      <PaneBody>
        <PaneTitle>{row.goal}</PaneTitle>
        <PaneSummary>
          {row.to ? `To ${row.to.name}` : "To yourself"}
          {" in "}
          {repoShortName(row.repo)}
          {row.branch ? `, branch ${row.branch}` : ""}
        </PaneSummary>
        <PaneFacts>
          <PaneFact label="Project">
            <span title={row.repo}>{row.repo}</span>
          </PaneFact>
          <PaneFact label="Branch">
            <span title={row.branch ?? undefined}>{row.branch ?? "none"}</span>
          </PaneFact>
          <PaneFact label="Commit">
            {row.headSha ? (
              <code className="font-mono" title={row.headSha}>
                {shortSha(row.headSha)}
              </code>
            ) : (
              "none"
            )}
          </PaneFact>
          <PaneFact label="Agent">
            {row.vendor ? vendorName(row.vendor) : "none"}
          </PaneFact>
          <PaneFact label="Saved">
            {new Date(row.createdAt).toLocaleString()}
          </PaneFact>
        </PaneFacts>

        {unpushed !== null && unpushed > 0 ? (
          <p
            role="note"
            className="mt-3.5 rounded-lg border border-mode-hold/40 bg-mode-hold/[0.12] px-3 py-2 text-xs leading-relaxed text-mode-hold-foreground"
          >
            {unpushed === 1
              ? "1 commit was not pushed when this was saved, so only that machine has it."
              : `${unpushed} commits were not pushed when this was saved, so only that machine has them.`}
          </p>
        ) : null}

        {status.kind === "waiting" ? (
          <p className="mt-3.5 text-xs leading-relaxed text-text-primary">
            Pick it up: type{" "}
            <code className="font-mono text-xs">handoff pick</code> in any agent
            in this project.
          </p>
        ) : null}

        {noteSections(row.note).map((section, index) => (
          <PaneSection
            key={`${section.heading ?? "lead"}-${index}`}
            title={section.heading ?? "Note"}
          >
            <p className="whitespace-pre-wrap text-xs leading-relaxed text-text-primary">
              {section.body}
            </p>
          </PaneSection>
        ))}

        {dirty.length > 0 ? (
          <PaneSection title="Uncommitted files">
            <p className="mb-1.5 text-xs text-text-tertiary">
              Changed but not committed when this was saved.
            </p>
            <ul className="flex flex-col gap-1 font-mono text-xs text-text-secondary">
              {dirty.map((file) => (
                <li key={file} className="truncate" title={file}>
                  {file}
                </li>
              ))}
            </ul>
          </PaneSection>
        ) : null}
      </PaneBody>
      {canWithdraw ? (
        <PaneFooter
          end={
            <Button
              size="sm"
              variant="ghost"
              className={PANE_ACTION}
              disabled={cancel.isPending}
              onClick={() => cancel.mutate(row.id)}
            >
              {cancel.isPending ? "Withdrawing" : "Withdraw"}
            </Button>
          }
        >
          <p className="text-xs text-text-tertiary">
            Withdrawn handoffs are never offered again.
          </p>
        </PaneFooter>
      ) : null}
    </SidePane>
  );
}

function HandoffsBody({
  rows,
  openId,
  onOpen,
}: {
  rows: HandoffRow[];
  openId: string | null;
  onOpen: (id: string) => void;
}): React.ReactElement {
  return (
    <>
      {rows.length === 0 ? (
        <NoHandoffs />
      ) : (
        <HandoffsList rows={rows} openId={openId} onOpen={onOpen} />
      )}
      {rows.length >= HANDOFFS_CAP ? (
        <p className={cn("py-3 text-xs text-text-tertiary", PAGE_GUTTER)}>
          The newest {HANDOFFS_CAP} handoffs.
        </p>
      ) : null}
    </>
  );
}

function HandoffsPage(): React.ReactElement {
  const [params, setParams] = useSearchParams();
  const openId = params.get("id");
  const { data, isLoading, isPending, isError, refetch, isFetching } =
    useHandoffs("mine");
  const open = openId ? (data?.find((row) => row.id === openId) ?? null) : null;

  const setOpenId = useCallback(
    (id: string | null): void => {
      setParams(
        (prev) => {
          const out = new URLSearchParams(prev);
          if (id) out.set("id", id);
          else out.delete("id");
          return out;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  const close = useCallback((): void => setOpenId(null), [setOpenId]);
  // J, K and the arrows walk the handoffs, as on Learnings and Threads.
  usePageListKeys({ opens: true });

  return (
    // The bar names the page and says what it holds, so the page passes no
    // description; `fullBleed` hands the body over with no inset of its own.
    // A row opens its handoff beside the list, as every page does.
    <HarborPage title={TITLE} fullBleed>
      <h1 className="sr-only">{TITLE}</h1>
      <SidePaneLayout>
        <PageScroll>
          {isLoading || (isPending && !isError) ? (
            <HandoffsSkeleton />
          ) : isError || !data ? (
            <div className="pt-4">
              <ListError
                what="handoffs"
                onRetry={() => void refetch()}
                retrying={isFetching}
              />
            </div>
          ) : (
            <HandoffsBody
              rows={data}
              openId={open?.id ?? null}
              onOpen={setOpenId}
            />
          )}
        </PageScroll>
        {open ? <HandoffPane key={open.id} row={open} onClose={close} /> : null}
      </SidePaneLayout>
    </HarborPage>
  );
}

export default HandoffsPage;
