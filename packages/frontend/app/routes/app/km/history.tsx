/**
 * `/history`: every change Harbor made, newest first, each with an undo
 * (plan, section 4). Undo puts files back, so it runs in the Harbor app; in a
 * plain browser the button stays, turned off, and says why on hover.
 *
 * A change that wrote files also has Restore: the files as Harbor kept them
 * just before it, put back whatever happened since (`harbor restore`). With
 * `?file=<path>` the pane lists every version Harbor kept of that one file.
 */
import { useCallback, useState } from "react";

import { History } from "lucide-react";
import { Link, useSearchParams } from "react-router";

import { useHistory, useKnowledgeItems } from "@/components/km/api";
import { harborBridge } from "@/components/km/bridge";
import { EmptyState } from "@/components/km/empty-state";
import { versionsBridge } from "@/components/km/file-versions";
import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import { LockedHint } from "@/components/km/locked-hint";
import {
  dayLabel,
  entryWroteFiles,
  reposOf,
  timeLabel,
} from "@/components/km/model";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  LIST_ROW_TITLE,
  ListGroupHead,
  ListHead,
  PageNote,
  PageScroll,
} from "@/components/km/page-frame";
import { Loading, OptionMark, PageBar } from "@/components/km/parts";
import { KM_NAMES, KM_PATHS } from "@/components/km/paths";
import { undoHistory, useDecisions } from "@/components/km/session-store";
import { SidePaneLayout } from "@/components/km/side-pane";
import {
  ChangeVersionsPane,
  FileVersionsPane,
} from "@/components/km/versions-pane";
import { LoadError } from "@/components/shared/load-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { HistoryEntry } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.history} | Harbor` }];
}

/** What a change did, in plain words, and the project it was in when that is known. */
function whatChanged(entry: HistoryEntry, repoIds: readonly string[]): string {
  const first = entry.changes[0];
  const path =
    first &&
    (first.type === "file-edit" ||
      first.type === "file-delete" ||
      first.type === "file-create")
      ? first.path
      : null;
  const repo = path
    ? repoIds.find((id) => path.includes(`/${id}/`))
    : undefined;
  const what =
    first?.type === "file-edit"
      ? "Changed a rules file"
      : first?.type === "file-create"
        ? "Made a rules file"
        : first?.type === "file-delete"
          ? "Removed a file"
          : first?.type === "guardrail"
            ? "Added a block"
            : first?.type === "harbor-rule"
              ? "Added a learning"
              : "Changed nothing on disk";
  return repo ? `${what} in ${repo}` : what;
}

/** "2 changes this week.", or since it started when none are this week. */
function headline(entries: readonly HistoryEntry[], now: Date): string {
  const weekAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  const thisWeek = entries.filter((e) => Date.parse(e.at) >= weekAgo).length;
  const n = thisWeek > 0 ? thisWeek : entries.length;
  const changes = `${n} ${n === 1 ? "change" : "changes"}`;
  return thisWeek > 0 ? `${changes} this week.` : `${changes} so far.`;
}

/** The list's columns: mark, Change, What, When, then Restore and Undo. */
const HISTORY_COLS =
  "grid-cols-[16px_minmax(0,1fr)_minmax(0,220px)_72px_148px] group-data-[pane]/pane:grid-cols-[16px_minmax(0,1fr)_72px_148px]";

/** The changes, newest first, grouped by the day they were made. */
function byDay(
  entries: readonly HistoryEntry[],
  now: Date,
): { label: string; entries: HistoryEntry[] }[] {
  const days: { label: string; entries: HistoryEntry[] }[] = [];
  for (const entry of entries) {
    const label = dayLabel(entry.at, now);
    const last = days[days.length - 1];
    if (last?.label === label) last.entries.push(entry);
    else days.push({ label, entries: [entry] });
  }
  return days;
}

/** The columns the changes sort by. When turns the days round; the others sort within a day. */
const HISTORY_SORTS = ["change", "what", "when"] as const;

export default function HistoryRoute(): React.ReactElement {
  const history = useHistory();
  const { sort, onSort } = useListSort(HISTORY_SORTS);
  const items = useKnowledgeItems();
  const repoIds = reposOf(items.data ?? []);
  const reopen = useDecisions((s) => s.reopen);
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set());
  /** Rows whose undo is running: their button waits, so a double click asks once. */
  const [undoing, setUndoing] = useState<ReadonlySet<string>>(new Set());
  const [params, setParams] = useSearchParams();
  const restoring = params.get("restore");
  const fileShown = params.get("file");
  const closePane = useCallback((): void => {
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        next.delete("restore");
        next.delete("file");
        return next;
      },
      { replace: true },
    );
  }, [setParams]);

  if (history.isError) {
    return (
      <>
        <PageBar title={KM_NAMES.history} />
        <div className="px-8 pt-8">
          <LoadError
            what={KM_NAMES.history}
            onRetry={() => void history.refetch()}
            retrying={history.isFetching}
          />
        </div>
      </>
    );
  }
  if (!history.data) {
    return (
      <>
        <PageBar title={KM_NAMES.history} />
        <Loading what={KM_NAMES.history} cols={HISTORY_COLS} toolbar={false} />
      </>
    );
  }

  const entries = [...history.data].sort((a, b) => b.at.localeCompare(a.at));
  const now = new Date();
  const days = byDay(
    sort.col === "when" && sort.dir === "asc"
      ? [...entries].reverse()
      : entries,
    now,
  ).map((day) =>
    sort.col === "when"
      ? day
      : {
          ...day,
          entries: sortRows(day.entries, sort, {
            change: (entry) => entry.summary,
            what: (entry) => whatChanged(entry, repoIds),
            when: (entry) => entry.at,
          }),
        },
  );
  const hasBridge = harborBridge() !== null;
  // Versions live on this Mac: only the desktop app reads them.
  const canRestore = versionsBridge() !== null;
  const openRestore = (entry: HistoryEntry): void => {
    const next = new URLSearchParams(params);
    next.delete("file");
    next.set("restore", entry.id);
    setParams(next, { replace: true });
  };
  const restoreEntry =
    restoring === null ? undefined : entries.find((e) => e.id === restoring);

  const undo = async (entry: HistoryEntry): Promise<void> => {
    setUndoing((set) => new Set([...set, entry.id]));
    const ok = await undoHistory(entry.id, entryWroteFiles(entry));
    setUndoing((set) => {
      const next = new Set(set);
      next.delete(entry.id);
      return next;
    });
    if (!ok) return;
    setUndone((set) => new Set([...set, entry.id]));
    if (entry.findingId) reopen(entry.findingId);
    void history.refetch();
  };

  return (
    <>
      <PageBar title={KM_NAMES.history} />
      {/* The bar names the page and says what it holds; the h1 is for
          screen readers. */}
      <h1 className="sr-only">{KM_NAMES.history}</h1>
      {entries.length > 0 && <PageNote>{headline(entries, now)}</PageNote>}
      <SidePaneLayout>
        <PageScroll>
          {entries.length > 0 && (
            <ListHead cols={HISTORY_COLS} sortable>
              <span />
              <SortHead
                label="Change"
                col="change"
                sort={sort}
                onSort={onSort}
              />
              <SortHead
                label="What"
                col="what"
                sort={sort}
                onSort={onSort}
                className="group-data-[pane]/pane:hidden"
              />
              {/* Newest first is the page's own order: a press shows the oldest first. */}
              <SortHead
                label="When"
                col="when"
                sort={sort}
                onSort={onSort}
                align="end"
              />
              <span />
            </ListHead>
          )}
          {entries.length === 0 && (
            <EmptyState
              icon={History}
              title="Nothing has changed yet"
              description={`When you change a rule, a memory or a skill in Harbor, or take a fix from ${KM_NAMES.toFix}, it shows here with an Undo that puts it back.`}
              action={
                <Button asChild size="sm" variant="outline">
                  <Link to={KM_PATHS.instructions}>
                    Open {KM_NAMES.instructions}
                  </Link>
                </Button>
              }
            />
          )}
          {days.map((day) => (
            <section key={day.label} aria-label={day.label}>
              <ListGroupHead label={day.label} count={day.entries.length} />
              {day.entries.map((entry) => {
                const isUndone =
                  entry.undoneAt !== null || undone.has(entry.id);
                return (
                  <div
                    key={entry.id}
                    className={cn(
                      LIST_GRID,
                      HISTORY_COLS,
                      LIST_ROW,
                      restoring === entry.id && LIST_ROW_OPEN,
                    )}
                  >
                    {/* What it did, as the choice's grey mark. */}
                    <OptionMark option={entry} />
                    <span
                      className={
                        isUndone
                          ? "truncate text-text-tertiary line-through"
                          : LIST_ROW_TITLE
                      }
                    >
                      {entry.summary}
                    </span>
                    <span className="truncate text-text-tertiary group-data-[pane]/pane:hidden">
                      {whatChanged(entry, repoIds)}
                    </span>
                    <span className="text-right tabular-nums text-text-tertiary">
                      {timeLabel(entry.at)}
                    </span>
                    <span className="flex items-center justify-self-end gap-1">
                      {canRestore && entryWroteFiles(entry) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs text-text-tertiary hover:text-text-primary"
                          onClick={() => openRestore(entry)}
                          aria-pressed={restoring === entry.id}
                        >
                          Restore
                        </Button>
                      )}
                      {isUndone ? (
                        <Badge
                          variant="outline"
                          className="border-border font-normal text-text-tertiary"
                        >
                          Undone
                        </Badge>
                      ) : (
                        <LockedHint
                          locked={!hasBridge && entryWroteFiles(entry)}
                        >
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-text-tertiary hover:text-text-primary"
                            onClick={() => void undo(entry)}
                            disabled={
                              undoing.has(entry.id) ||
                              (!hasBridge && entryWroteFiles(entry))
                            }
                          >
                            Undo
                          </Button>
                        </LockedHint>
                      )}
                    </span>
                  </div>
                );
              })}
            </section>
          ))}
        </PageScroll>
        {restoreEntry && (
          <ChangeVersionsPane
            key={restoreEntry.id}
            historyId={restoreEntry.id}
            summary={restoreEntry.summary}
            onClose={closePane}
          />
        )}
        {fileShown && !restoreEntry && (
          <FileVersionsPane
            key={fileShown}
            path={fileShown}
            onClose={closePane}
          />
        )}
      </SidePaneLayout>
    </>
  );
}
