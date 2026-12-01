// `?space=` on the Library pages.
//
// `/context/rules` has a URL-driven space filter so the sidebar can deep link
// to it. `/context/memory` needs the same,
// because every `all →` on the space home lands on one of them and a link
// that drops its filter sends the reader to every row instead of the few they asked for.
//
// One shared helper reads the param, names it and offers a way out, so the
// pages cannot disagree. The chip matters most: it says why the list is short.
//
// The filter's meaning is *filed here*, not *reaches here*. It is a
// plain equality on the row's own rung, so the workspace-wide rows that also
// reach these agents are deliberately absent. The space home says so in words
// on its inherited line; this is the surface that list belongs to.

import { X } from "lucide-react";

import { useWorkspaceStore } from "@/stores/workspaces";

import { useUrlFilter } from "./url-filter";

/** The Space filter's search param. */
export const SPACE_PARAM = "space";
/**
 * Its name from when a Space was called a project, still read so bookmarks
 * and shared links keep their filter. A write drops it.
 */
export const LEGACY_SPACE_PARAM = "project";

export interface SpaceFilter {
  /** The space id from `?space=`, or undefined when unfiltered. */
  spaceId: string | undefined;
  /** Its display name, or null when the id names nothing we know about. */
  spaceName: string | null;
  /**
   * The collapsed Knowledge list drives this from a `Space ▾`
   * chip rather than only arriving with it pre-set from a link, so the filter
   * needs a way in as well as a way out. Writes the same param, so a chosen
   * Space is as linkable as a followed one.
   */
  set: (spaceId: string | null) => void;
  clear: () => void;
}

export function useSpaceFilter(): SpaceFilter {
  // The read/write/clear moved to `url-filter.ts` when
  // Review needed the same shape for four more params. Same param, same
  // `replace: true`; this hook keeps only what is specific to `?space=`,
  // which is resolving the id to a name.
  const filter = useUrlFilter(SPACE_PARAM, LEGACY_SPACE_PARAM);
  const spaceId = filter.value;

  const spaceName = useWorkspaceStore((state) =>
    spaceId
      ? (state.activeWorkspace?.spaces?.find((space) => space.id === spaceId)
          ?.name ?? null)
      : null,
  );

  return {
    spaceId,
    spaceName,
    set: filter.set,
    clear: filter.clear,
  };
}

/**
 * A removable chip, never a silent narrowing. Renders nothing when unfiltered,
 * so callers can drop it into a filter bar unconditionally.
 */
export function SpaceFilterChip({
  filter,
  fallbackLabel,
}: {
  filter: SpaceFilter;
  /** The rung's noun from `useScopeVocabulary`: "Space". Shown only
   *  when the id resolves to no known space. */
  fallbackLabel: string;
}) {
  if (!filter.spaceId) return null;

  return (
    <button
      type="button"
      onClick={filter.clear}
      className="flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2 text-xs text-text-secondary hover:bg-sidebar-accent"
    >
      <span className="truncate">{filter.spaceName ?? fallbackLabel}</span>
      <X className="size-3 shrink-0 text-text-tertiary" />
    </button>
  );
}
