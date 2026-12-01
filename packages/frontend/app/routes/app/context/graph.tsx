/**
 * `/graph`: the brain, drawn.
 *
 * Its own route, with no page header. Content runs edge to edge and the chrome
 * floats on glass above it. The shell's breadcrumb already reads `Graph`, so
 * this route publishes its label with `usePublishBreadcrumbLabel` instead of
 * using `ContextPage`, whose shared shell always renders a header.
 */
import { useMemo } from "react";

import { GraphSkeleton } from "@/components/kg/graph-skeleton";
import { KgGraphView } from "@/components/kg/kg-graph-view";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import {
  useKgManifest,
  useKgSpaces,
  useKgWorkspaceManifest,
  useWorkspaceBrainMap,
} from "@/lib/api/kg";
import { FACT_MASS } from "@/lib/edition-copy";
import { usePublishBreadcrumbLabel } from "@/stores/breadcrumb";
import { useWorkspaceStore } from "@/stores/workspaces";

import { collapseChunks } from "./_graph/collapse-chunks";
import {
  filterAtomsByKind,
  kindLabel,
  parseKindKey,
  type KindKey,
} from "./_graph/graph-filters";
import { GraphToolbar } from "./_graph/graph-toolbar";
import { LEGACY_SPACE_PARAM, SPACE_PARAM } from "./_kb/space-filter";
import { useUrlFilter, useUrlQuery } from "./_kb/url-filter";

export function meta() {
  return [{ title: "Graph | Harbor" }];
}

export default function GraphRoute(): React.ReactElement {
  usePublishBreadcrumbLabel("Graph");

  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const workspaceId = activeWorkspace?.id ?? null;

  /**
   * The space list comes from `/kg/spaces`, not the workspace store: only
   * this endpoint knows whether a space has a manifest, and a space
   * without one cannot draw a node. See `GraphToolbar`'s `GraphSpace`.
   */
  const kgSpacesQuery = useKgSpaces();
  const spaces = useMemo(
    () =>
      (kgSpacesQuery.data?.spaces ?? [])
        .filter((p) => p.workspaceId === workspaceId)
        .map((p) => ({
          id: p.id,
          name: p.name,
          hasManifest: p.hasManifest,
          atomCount: p.atomCount,
        })),
    [kgSpacesQuery.data?.spaces, workspaceId],
  );

  /**
   * The lens is the URL: `?kind=`, `?space=` (the Space, named as
   * `/knowledge` names it) and the search's `?q=`, all written with `replace`.
   * Back from a node's page keeps the narrowing, and a narrowed graph is a
   * link.
   */
  const kindParam = useUrlFilter("kind");
  const spaceParam = useUrlFilter(SPACE_PARAM, LEGACY_SPACE_PARAM);
  const [search, setSearch] = useUrlQuery("q");
  const kind = parseKindKey(kindParam.value);
  const setKind = (next: KindKey): void =>
    kindParam.set(next === "ALL" ? null : next);
  // A Space the menu does not offer (a stale or hand-typed link) is no Space,
  // once the list has arrived to say so.
  const selectedSpaceId =
    spaceParam.value &&
    (kgSpacesQuery.isPending ||
      spaces.some((space) => space.id === spaceParam.value))
      ? spaceParam.value
      : null;

  const workspaceManifest = useKgWorkspaceManifest(
    selectedSpaceId ? null : workspaceId,
  );
  const spaceManifest = useKgManifest(selectedSpaceId);
  // The brain-map is workspace-level - its community assignment covers space
  // atoms too - so it is fetched by workspace regardless of the space filter.
  const brainMapQuery = useWorkspaceBrainMap(workspaceId);
  const brainMap = brainMapQuery.data?.data ?? null;

  /**
   * The brain map counts as "loaded". The manifest and the brain map are two
   * requests; painting on the manifest alone would lay the graph out and
   * colour it by type, then re-colour and re-settle it when the map arrives.
   *
   * Gated on `isLoading`, not on `!brainMap`: the map can legitimately resolve
   * to null (a cold cache, a workspace too small to cluster), and gating on the
   * value would hang the page there.
   */
  const isLoading =
    (selectedSpaceId ? spaceManifest.isLoading : workspaceManifest.isLoading) ||
    // Always waited on, since the graph is always coloured and laid out by
    // cluster.
    brainMapQuery.isLoading;
  // A failure offers a retry. `!data` keeps a failed background refetch on
  // the graph already drawn.
  const manifest = selectedSpaceId ? spaceManifest : workspaceManifest;
  const failed = manifest.isError && !manifest.data;
  const updatedAt = selectedSpaceId
    ? spaceManifest.data?.manifest?.updatedAt
    : workspaceManifest.data?.manifest?.updatedAt;

  // The `?? []` fallbacks live INSIDE the memo. Written outside it, an
  // absent manifest mints a fresh `[]` on every render and `collapseChunks`
  // re-runs over the whole workspace for a value that never changed.
  const collapsedAtoms = useMemo(
    () =>
      collapseChunks(
        (selectedSpaceId
          ? spaceManifest.data?.manifest?.atoms
          : workspaceManifest.data?.manifest?.atoms) ?? [],
      ),
    [
      selectedSpaceId,
      spaceManifest.data?.manifest?.atoms,
      workspaceManifest.data?.manifest?.atoms,
    ],
  );
  const filteredAtoms = useMemo(
    () => filterAtomsByKind(collapsedAtoms, kind),
    [collapsedAtoms, kind],
  );

  // The kind lens emptied a graph that is not itself empty - a state the user
  // caused and can undo, which is a different thing from "this workspace has no
  // knowledge yet" and needs a different way out.
  const filteredToEmpty =
    collapsedAtoms.length > 0 && filteredAtoms.length === 0;

  return (
    <div className="relative h-full min-h-0 w-full overflow-hidden bg-background">
      {/* The page has no visible heading on purpose (see the top of this
          file), but a screen reader still needs one to land on. */}
      <h1 className="sr-only">Graph</h1>
      {!workspaceId ? (
        <GraphMessage>No workspace selected.</GraphMessage>
      ) : isLoading ? (
        /* The skeleton draws the field, both glass control clusters and the
           inspector; `KgGraphView` picks up the same constellation on the
           other side of this branch. See `graph-skeleton.tsx`. */
        <GraphSkeleton />
      ) : failed ? (
        <div className="flex h-full items-center justify-center px-6">
          <LoadError
            what="the graph"
            onRetry={() => manifest.refetch()}
            retrying={manifest.isFetching}
          />
        </div>
      ) : collapsedAtoms.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center text-sm text-text-tertiary">
          <p className="font-medium text-text-secondary">No graph yet.</p>
          <p className="mt-1">
            Approve some rules or {FACT_MASS} and they&apos;ll show up here.
          </p>
        </div>
      ) : filteredToEmpty ? (
        /* The filter, not the workspace, is why this is empty, so the copy
           names the filter and the way out is one click. `KgGraphView`'s own
           empty state would blame the workspace and unmount the inspector. */
        <div className="flex h-full flex-col items-center justify-center text-sm text-text-tertiary">
          <p className="font-medium text-text-secondary">
            No {kindLabel(kind).toLowerCase()} in this graph.
          </p>
          <p className="mt-1">
            The workspace has {collapsedAtoms.length.toLocaleString()}{" "}
            {collapsedAtoms.length === 1 ? "item" : "items"} under other kinds.
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-4"
            onClick={() => setKind("ALL")}
          >
            Show all
          </Button>
        </div>
      ) : (
        <KgGraphView
          atoms={filteredAtoms}
          brainMap={brainMap}
          updatedAt={updatedAt}
          isFiltered={kind !== "ALL" || selectedSpaceId !== null}
          search={search}
          onSearchChange={setSearch}
        />
      )}

      {/* The lens pill, centred because the canvas owns its corners (search and
          the numbers top-left, Insights top-right, zoom bottom-left).
          `pointer-events` is off on the rail and on for the pill, so the canvas
          either side of it still pans. Below `md` it drops to a second row,
          since the three controls do not fit one 375px line. */}
      <div className="pointer-events-none absolute inset-x-0 top-12 z-20 flex justify-center p-3 md:top-0">
        <div className="pointer-events-auto min-w-0 max-w-full">
          <GraphToolbar
            kind={kind}
            onKindChange={setKind}
            spaces={spaces}
            selectedSpaceId={selectedSpaceId}
            onSpaceChange={spaceParam.set}
          />
        </div>
      </div>
    </div>
  );
}

function GraphMessage({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
      {children}
    </div>
  );
}
