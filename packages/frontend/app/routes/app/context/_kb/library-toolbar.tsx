// Shared filter bar for the library lists (Rules / Memory).
//
// Before this, Rules and Memory had no search at all: three 130px dropdowns and
// nothing else, against lists that run to dozens of rows. Finding a known rule
// meant scrolling.
//
// Search is client-side and instant. The lists are already fetched whole (no
// pagination on any of these endpoints), so a round trip would only add
// latency to something that should feel immediate.

import { Search, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function LibraryToolbar({
  query,
  onQueryChange,
  placeholder,
  inputType,
  filters,
  isFiltered,
  onClear,
  resultCount,
  totalCount,
  noun,
  footer,
}: {
  query: string;
  onQueryChange: (next: string) => void;
  placeholder: string;
  /**
   * `"search"` makes this a `searchbox` rather than a second `textbox`.
   *
   * Needed by Review, whose rows expand into textareas: with the default type
   * there are two `textbox` roles on the page and "the editor's field" stops
   * being unambiguous to assistive tech and to the tests. The native clear
   * affordance is suppressed in CSS below - the X here is the one we control.
   */
  inputType?: "search";
  /** The page's own <Select> controls. */
  filters: React.ReactNode;
  /**
   * True when any filter or the search box is narrowing the list.
   *
   * Leave the four count props off and the built-in count line does not
   * render at all. Review owns its own - a paged list has a *page window*
   * ("Showing 25 of 76") on top of a *match set*, and stacking this line above
   * that one is how a reader finds two counters that appear to disagree
   * (`knowledge.tsx` makes the same call for the same reason).
   */
  isFiltered?: boolean;
  onClear?: () => void;
  resultCount?: number;
  totalCount?: number;
  /** Plural noun for the count line, e.g. "rules". */
  noun?: string;
  /**
   * A second row under the search line - chips, selection controls, a shortcut
   * legend. Rendered inside the toolbar so a sticky container has one child to
   * pin rather than three siblings that can drift apart under it.
   */
  footer?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1">
        {/* The same radius as the filter pills beside it (mixed radii in one row
            read as assembled rather than designed), and `gap-1` between the
            pills with `mr-2` after the field, so the filters read as one
            cluster. `bg-card` is correct on both callers: solid against the
            translucent glass panel, raised against the bare canvas. */}
        <div className="relative mr-2 min-w-[180px] flex-1 sm:max-w-[240px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-text-tertiary" />
          <Input
            type={inputType}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            className="h-8 rounded-lg pl-8 pr-8 text-sm placeholder:text-text-tertiary [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onQueryChange("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-tertiary transition-colors hover:text-text-primary"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
        {filters}
      </div>

      {footer}

      {/* A count is the cheapest way to make filtering legible: you can see the
          list narrow without counting rows, and you always have one click back
          to everything. */}
      {isFiltered && resultCount !== undefined && (
        <div className="flex items-center gap-2 text-xs text-text-tertiary">
          <span className="tabular-nums">
            {resultCount} of {totalCount} {noun}
          </span>
          <Button variant="ghost" size="sm" onClick={onClear}>
            Clear filters
          </Button>
        </div>
      )}
    </div>
  );
}
