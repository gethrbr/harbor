// What a source row says about the document behind it: whether Harbor could
// read it, whether it is still reading, how many rules came from it, and when
// it was last read.

import { RefreshCw } from "lucide-react";

import type { KnowledgeTreeSource } from "@/lib/api/knowledge-tree";

import { formatTimeAgo } from "../_kb/drawer-chrome";

const rules = (count: number): string =>
  count === 0 ? "No rules" : count === 1 ? "1 rule" : `${count} rules`;

/**
 * Rides at the end of the title line, like the Draft mark: the table's rule is
 * one row, one line. The reason a source could not be read is the badge's
 * tooltip, and the page is still one click from its row's `⋯` Re-sync.
 *
 * `busy` is the row's own Re-sync spinner, which says the same thing as
 * "Reading…" and must not sit beside it.
 */
export function SourceState({
  source,
  busy,
}: {
  source: KnowledgeTreeSource;
  busy: boolean;
}) {
  // Archived: the row's Archived mark says it all.
  if (source.status === "PAUSED") return null;

  const failed = source.status === "ERROR";
  const reading = !failed && source.lastExtractedAt === null;
  const readAt = source.lastReadAt ?? source.lastExtractedAt;

  return (
    <>
      {failed && (
        <span
          className="shrink-0 rounded border border-destructive/40 px-1.5 py-0.5 text-2xs leading-none text-destructive"
          title={source.extractionError ?? undefined}
        >
          Couldn&apos;t read
          {source.extractionError && (
            <span className="sr-only">: {source.extractionError}</span>
          )}
        </span>
      )}
      {reading && !busy && (
        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-text-tertiary">
          <RefreshCw className="size-3 animate-spin" aria-hidden />
          Reading…
        </span>
      )}
      {!reading && (
        <span
          className="hidden shrink-0 text-xs text-text-tertiary tabular-nums md:inline"
          title={
            source.siteUrl
              ? `Harbor reads this page again every day, with every page under ${source.siteUrl}`
              : undefined
          }
        >
          {rules(source.conventionCount)}
          {!failed && readAt && ` · read ${formatTimeAgo(readAt)}`}
        </span>
      )}
    </>
  );
}
