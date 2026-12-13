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
import { ListError } from "@/components/km/list-error";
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
import {
  LIST_ROW_FOCUS,
  usePageListKeys,
} from "@/components/km/page-list-keys";
import { Loading, OptionMark, PageBar } from "@/components/km/parts";
import { KM_NAMES, KM_PATHS } from "@/components/km/paths";
import { undoHistory, useDecisions } from "@/components/km/session-store";
import { SidePaneLayout } from "@/components/km/side-pane";
import {
  ChangeVersionsPane,
  FileVersionsPane,
} from "@/components/km/versions-pane";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Change, HistoryEntry } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.history} | Harbor` }];
}

/** "1 skill", "27 skills". */
function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The words for a whole change, told from its first part and how many parts share that type. */
function changeWords(
  first: Change | undefined,
  changes: readonly Change[],
): string {
  if (!first) return "Changed nothing on disk";
  const same = changes.filter((c) => c.type === first.type);
  switch (first.type) {
    case "file-edit":
      return "Changed a rules file";
    case "file-create":
      return "Made a rules file";
    case "file-delete":
      return "Removed a file";
    case "guardrail":
      return "Added a block";
    case "harbor-rule":
      return "Added a learning";
    case "skill-setting": {
      const skills = count(same.length, "skill");
      if (same.every((c) => c.type === "skill-setting" && c.value === "off")) {
        return `Turned off ${skills}`;
      }
      if (same.every((c) => c.type === "skill-setting" && c.value === null)) {
        return `Turned ${skills} back on`;
      }
      return `Changed how ${skills} load`;
    }
    case "plugin-setting": {
      const plugins = count(same.length, "plugin");
      if (same.every((c) => c.type === "plugin-setting" && c.value === false)) {
        return `Turned off ${plugins}`;
      }
      if (same.every((c) => c.type === "plugin-setting" && c.value === true)) {
        return `Turned on ${plugins}`;
      }
      return `Changed ${plugins}`;
    }
    case "skill-create":
      return "Made a skill";
    case "skill-remove":
      return same.length === 1
        ? "Removed a skill"
        : `Removed ${count(same.length, "skill")}`;
    case "skill-move":
      return "Moved a skill";
    case "none":
      return "Changed nothing on disk";
    default: {
      // A new change type must get its own words here, not fall through.
      const unknown: never = first;
      return unknown;
    }
  }
}

/** What a change did, in plain words, and the project it was in when all of it was in one. */
function whatChanged(entry: HistoryEntry, repoIds: readonly string[]): string {
  const what = changeWords(entry.changes[0], entry.changes);
  const repos = new Set(
    entry.changes.flatMap((c) =>
      "path" in c
        ? [repoIds.find((id) => c.path.includes(`/${id}/`)) ?? null]
        : [],
    ),
  );
  const [repo] = repos;
  return repos.size === 1 && repo ? `${what} in ${repo}` : what;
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
  usePageListKeys({ opens: false });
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
        <div className="pt-4">
          <ListError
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
      {/* The note is inside the layout, so an open pane stands full height
          under the page bar (`side-pane.tsx`). */}
      <SidePaneLayout>
        {entries.length > 0 && <PageNote>{headline(entries, now)}</PageNote>}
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
                  // No pane of its own: J and K move focus row to row, Tab
                  // reaches Restore and Undo, and Esc after Restore comes back here.
                  <div
                    key={entry.id}
                    data-list-row=""
                    tabIndex={-1}
                    aria-current={restoring === entry.id ? "true" : undefined}
                    className={cn(
                      LIST_GRID,
                      HISTORY_COLS,
                      LIST_ROW,
                      LIST_ROW_FOCUS,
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
