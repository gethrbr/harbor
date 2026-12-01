/**
 * `/handoffs`: the handoffs your agents wrote.
 *
 * The agent writes the note; this page only reads it. A person types
 * `handoff` in their coding agent, the agent writes Goal / Done / Next and the
 * rest, and Harbor keeps it with the repo, branch and commit. `handoff pick` in
 * any agent loads it. The one thing this page changes is withdrawing a handoff
 * nobody has picked up yet.
 *
 * One row, one line (design-system 4.10). Detail lives in the drawer, which
 * `?id=` opens.
 */
import { useState } from "react";

import { ArrowRightLeft } from "lucide-react";
import { useSearchParams } from "react-router";

import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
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

import { ContextPage } from "./context/_components/context-primitives";
import {
  DrawerBody,
  DrawerFact,
  DrawerFacts,
  DrawerFooter,
  DrawerReadBody,
  DrawerSection,
  KNOWLEDGE_DRAWER_PANEL,
} from "./context/_kb/drawer-chrome";

const TITLE = "Handoffs";
const DESCRIPTION =
  "Where you left off, saved by your agent with the repo, branch and commit, so you can pick it up in any agent.";

export function meta() {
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

/** A 2x2 dot per design-system "Status dots": no coloured badge in a row. */
const STATUS_DOT: Record<HandoffStatusKind, string> = {
  waiting: "bg-[hsl(var(--certainty-yellow-text))]",
  picked: "bg-[hsl(var(--certainty-green-text))]",
  expired: "bg-neutral-300",
  withdrawn: "bg-neutral-300",
};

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

/** Who the handoff is for. */
function otherPerson(row: HandoffRow): string {
  return row.to ? row.to.name : "You";
}

function StatusText({ status }: { status: HandoffStatus }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span
        className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[status.kind])}
        aria-hidden
      />
      <span className="truncate">{status.label}</span>
    </span>
  );
}

/** Branch and saved time hide on narrow windows; goal, person and status stay. */
const SHOWN_FROM_LG = "hidden lg:table-cell";
const SHOWN_FROM_XL = "hidden xl:table-cell";

function HandoffTableRow({
  row,
  now,
  onOpen,
}: {
  row: HandoffRow;
  now: Date;
  onOpen: (id: string) => void;
}) {
  const status = handoffStatus(row, now);
  const quiet = status.kind === "expired" || status.kind === "withdrawn";
  return (
    <tr
      className={cn(
        "h-11 cursor-pointer border-b border-neutral-150 text-sm transition-colors duration-press hover:bg-neutral-100 active:bg-neutral-150",
        quiet && "text-text-secondary",
      )}
      // A wider mouse target for the goal's button, which is the keyboard's
      // and the screen reader's way in.
      onClick={() => onOpen(row.id)}
    >
      <td className="truncate pl-4 pr-4">
        <button
          type="button"
          className="max-w-full truncate text-left font-medium text-text-primary"
          onClick={(event) => {
            event.stopPropagation();
            onOpen(row.id);
          }}
        >
          {row.goal}
        </button>
      </td>
      <td className="truncate pr-4 text-text-primary" title={row.repo}>
        {repoShortName(row.repo)}
      </td>
      <td
        className={cn(
          SHOWN_FROM_LG,
          "truncate pr-4 font-mono text-xs text-text-secondary",
        )}
        title={row.branch ?? ""}
      >
        {row.branch ?? (
          <span className="font-sans text-text-tertiary">none</span>
        )}
      </td>
      <td className={cn(SHOWN_FROM_XL, "truncate pr-4 text-text-secondary")}>
        {row.vendor ? (
          vendorName(row.vendor)
        ) : (
          <span className="text-text-tertiary">none</span>
        )}
      </td>
      <td className="truncate pr-4 text-text-secondary">{otherPerson(row)}</td>
      <td
        className={cn(
          SHOWN_FROM_LG,
          "truncate whitespace-nowrap pr-4 tabular-nums text-text-secondary",
        )}
        title={new Date(row.createdAt).toLocaleString()}
      >
        {formatSaved(row.createdAt, now)}
      </td>
      <td className="pr-4 text-text-secondary">
        <StatusText status={status} />
      </td>
    </tr>
  );
}

function HandoffsTable({
  rows,
  onOpen,
}: {
  rows: HandoffRow[];
  onOpen: (id: string) => void;
}) {
  const now = new Date();
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] table-fixed border-collapse text-left lg:min-w-[760px] xl:min-w-[900px]">
          <thead>
            <tr className="border-b border-border/60 [&>th]:py-2.5 [&>th]:label-tech [&>th]:text-text-tertiary">
              <th scope="col" className="pl-4 pr-4">
                Goal
              </th>
              <th scope="col" className="w-[140px] pr-4">
                Repo
              </th>
              <th scope="col" className={cn(SHOWN_FROM_LG, "w-[160px] pr-4")}>
                Branch
              </th>
              <th scope="col" className={cn(SHOWN_FROM_XL, "w-[120px] pr-4")}>
                Agent
              </th>
              <th scope="col" className="w-[130px] pr-4">
                To
              </th>
              <th scope="col" className={cn(SHOWN_FROM_LG, "w-[100px] pr-4")}>
                Saved
              </th>
              <th scope="col" className="w-[190px] pr-4">
                Status
              </th>
            </tr>
          </thead>
          <tbody className="[&>tr:last-child]:border-b-0">
            {rows.map((row) => (
              <HandoffTableRow
                key={row.id}
                row={row}
                now={now}
                onOpen={onOpen}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function HandoffsSkeleton() {
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="h-[37px] border-b border-border bg-neutral-50" />
      {[0, 1, 2, 3].map((row) => (
        <div
          key={row}
          className="flex h-11 items-center gap-6 border-b border-neutral-150 px-4 last:border-b-0"
        >
          <Skeleton className="h-3.5 flex-1" />
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-3.5 w-28" />
        </div>
      ))}
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-8 py-14 text-center">
      <div className="flex size-10 items-center justify-center rounded-full bg-neutral-100">
        <ArrowRightLeft
          className="size-5 text-text-tertiary"
          aria-hidden="true"
        />
      </div>
      <div className="max-w-md space-y-1.5">
        <p className="text-sm font-medium text-text-primary">
          No handoffs yet.
        </p>
        <p className="text-xs leading-relaxed text-text-secondary">
          A handoff is a note your agent writes about where the work stands: the
          goal, what is done, what is next, and the repo, branch and commit.
          {" Pick it up later in any agent."}
        </p>
        <p className="text-xs leading-relaxed text-text-secondary">
          Type <code className="font-mono text-xs">handoff</code> in any agent
          to save where you are.
        </p>
      </div>
    </div>
  );
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function HandoffDrawer({
  row,
  onClose,
}: {
  row: HandoffRow | null;
  onClose: () => void;
}) {
  const cancel = useCancelHandoff();
  // Kept while the sheet animates out, so it does not empty as it closes.
  const [shown, setShown] = useState<HandoffRow | null>(row);
  if (row && row !== shown) setShown(row);
  const current = row ?? shown;

  const now = new Date();
  const status = current ? handoffStatus(current, now) : null;
  const canWithdraw = status?.kind === "waiting";
  const dirty = current?.gitState?.dirty ?? [];
  const unpushed = current?.gitState?.unpushed ?? null;

  return (
    <Sheet
      open={row !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" className={KNOWLEDGE_DRAWER_PANEL}>
        {current && status ? (
          <>
            <header className="flex shrink-0 flex-col gap-0.5 px-5 pb-3 pr-14 pt-4">
              <SheetTitle>{current.goal}</SheetTitle>
              <SheetDescription className="text-xs leading-snug text-text-tertiary">
                {current.to ? `To ${current.to.name}` : "To yourself"}
                {" in "}
                {repoShortName(current.repo)}
                {current.branch ? `, branch ${current.branch}` : ""}
              </SheetDescription>
            </header>
            <DrawerBody>
              <DrawerFacts>
                <DrawerFact label="Status">
                  <span className="inline-flex justify-end">
                    <StatusText status={status} />
                  </span>
                </DrawerFact>
                <DrawerFact label="Repo">{current.repo}</DrawerFact>
                <DrawerFact label="Branch">
                  {current.branch ?? "none"}
                </DrawerFact>
                <DrawerFact label="Commit">
                  {current.headSha ? (
                    <code className="font-mono" title={current.headSha}>
                      {shortSha(current.headSha)}
                    </code>
                  ) : (
                    "none"
                  )}
                </DrawerFact>
                <DrawerFact label="Agent">
                  {current.vendor ? vendorName(current.vendor) : "none"}
                </DrawerFact>
                <DrawerFact label="Saved">
                  {new Date(current.createdAt).toLocaleString()}
                </DrawerFact>
              </DrawerFacts>

              {unpushed !== null && unpushed > 0 ? (
                <p
                  role="note"
                  className="rounded-lg border border-mode-hold/40 bg-mode-hold/[0.12] px-3 py-2 text-xs leading-relaxed text-mode-hold-foreground"
                >
                  {unpushed === 1
                    ? "1 commit was not pushed when this was saved, so only that machine has it."
                    : `${unpushed} commits were not pushed when this was saved, so only that machine has them.`}
                </p>
              ) : null}

              {status.kind === "waiting" ? (
                <p className="text-sm text-text-primary">
                  Pick it up: type{" "}
                  <code className="font-mono text-xs">handoff pick</code> in any
                  agent on this repo.
                </p>
              ) : null}

              {noteSections(current.note).map((section, index) => (
                <DrawerSection
                  key={`${section.heading ?? "lead"}-${index}`}
                  title={section.heading ?? undefined}
                >
                  <DrawerReadBody>{section.body}</DrawerReadBody>
                </DrawerSection>
              ))}

              {dirty.length > 0 ? (
                <DrawerSection
                  title="Uncommitted files"
                  subtitle="Changed but not committed when this was saved."
                >
                  <ul className="flex flex-col gap-1 font-mono text-xs text-text-secondary">
                    {dirty.map((file) => (
                      <li key={file} className="truncate" title={file}>
                        {file}
                      </li>
                    ))}
                  </ul>
                </DrawerSection>
              ) : null}
            </DrawerBody>
            {canWithdraw ? (
              <DrawerFooter>
                <p className="text-xs text-text-tertiary">
                  Withdrawn handoffs are never offered again.
                </p>
                <Button
                  size="sm"
                  variant="destructive-ghost"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate(current.id)}
                >
                  {cancel.isPending ? "Withdrawing" : "Withdraw"}
                </Button>
              </DrawerFooter>
            ) : null}
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function HandoffsBody({
  rows,
  openId,
  onOpen,
  onClose,
}: {
  rows: HandoffRow[];
  openId: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const open = openId ? (rows.find((row) => row.id === openId) ?? null) : null;
  return (
    <div className="flex flex-col gap-2">
      {rows.length === 0 ? (
        <EmptyState />
      ) : (
        <HandoffsTable rows={rows} onOpen={onOpen} />
      )}
      {rows.length >= HANDOFFS_CAP ? (
        <p className="px-1 text-2xs text-text-tertiary">
          The newest {HANDOFFS_CAP} handoffs.
        </p>
      ) : null}
      <HandoffDrawer row={open} onClose={onClose} />
    </div>
  );
}

function HandoffsPage() {
  const [params, setParams] = useSearchParams();
  const openId = params.get("id");
  const { data, isLoading, isError, refetch, isFetching } = useHandoffs("mine");

  const update = (next: { id?: string | null }): void => {
    setParams(
      (prev) => {
        const out = new URLSearchParams(prev);
        if (next.id !== undefined) {
          if (next.id) out.set("id", next.id);
          else out.delete("id");
        }
        return out;
      },
      { replace: true },
    );
  };

  return (
    <ContextPage title={TITLE} description={DESCRIPTION}>
      {isLoading ? (
        <HandoffsSkeleton />
      ) : isError || !data ? (
        <LoadError
          what="handoffs"
          onRetry={() => refetch()}
          retrying={isFetching}
        />
      ) : (
        <HandoffsBody
          rows={data}
          openId={openId}
          onOpen={(id) => update({ id })}
          onClose={() => update({ id: null })}
        />
      )}
    </ContextPage>
  );
}

export default HandoffsPage;
