/**
 * The app's pager: a range readout, a page-size selector, and two arrows.
 *
 * The range readout is the part that matters. "51-100 of 412" says both where
 * the reader is and how much is left; a bare `‹ 2 ›` says neither.
 *
 * `pageSizeOptions` is a prop because each list wants its own ladder.
 * `page.pageCount` may be known before later pages are fetched, so
 * `onPageChange` may return a promise and the arrows take `busy` meanwhile.
 */
import { useId } from "react";

import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** Where the reader is in a list. 1-based, like the readout it produces. */
export interface PageState {
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
  /** 1-based index of the first row on this page; 0 when there are none. */
  readonly from: number;
  readonly to: number;
}

export function ListPagination({
  page,
  pageSize,
  pageSizeOptions,
  onPageChange,
  onPageSizeChange,
  noun,
  busy = false,
}: {
  page: PageState;
  pageSize: number;
  pageSizeOptions: readonly number[];
  onPageChange: (next: number) => void;
  onPageSizeChange: (next: number) => void;
  /** Plural, e.g. "items". */
  noun: string;
  /** A page change that is still in flight. Disables the arrows and spins. */
  busy?: boolean;
}) {
  const pageSizeId = useId();

  // One page of results needs no controls - but the size selector still earns
  // its place the moment there is more than one page to choose between.
  if (page.total === 0) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-1">
      <p className="text-xs text-text-tertiary">
        <span className="tabular-nums">
          {page.from}–{page.to}
        </span>{" "}
        of <span className="tabular-nums">{page.total}</span> {noun}
      </p>

      <div className="flex items-center gap-3">
        <div className="flex items-center gap-1.5">
          {/* A `<label>`, so "Per page" is the select's name: it was a span
              beside a trigger that announced only its number. */}
          <label htmlFor={pageSizeId} className="text-xs text-text-tertiary">
            Per page
          </label>
          <Select
            value={String(pageSize)}
            onValueChange={(value) => onPageSizeChange(Number(value))}
          >
            <SelectTrigger id={pageSizeId} className="h-7 w-[72px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {pageSizeOptions.map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {size}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {page.pageCount > 1 && (
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Previous page"
              disabled={busy || page.page <= 1}
              onClick={() => onPageChange(page.page - 1)}
            >
              <ChevronLeft className="!size-3.5" />
            </Button>
            <span className="px-1 text-xs tabular-nums text-text-secondary">
              {page.page} / {page.pageCount}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Next page"
              disabled={busy || page.page >= page.pageCount}
              onClick={() => onPageChange(page.page + 1)}
            >
              {busy ? (
                <Loader2 className="!size-3.5 animate-spin" />
              ) : (
                <ChevronRight className="!size-3.5" />
              )}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
