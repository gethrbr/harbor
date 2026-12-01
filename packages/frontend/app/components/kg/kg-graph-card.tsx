// The side card: the picked node, the open island, or the graph's overview.
import {
  type ReactNode,
  type ReactElement,
  type Dispatch,
  type SetStateAction,
} from "react";

import { AnimatePresence, motion } from "framer-motion";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { type BrainMap } from "@/lib/api/kg";
import { DrawerSection } from "@/routes/app/context/_kb/drawer-chrome";

import { atomTitle } from "./graph-metrics";
import {
  type GraphNode,
  type DrawnIsland,
  type GraphLink,
  readableTags,
  getKindPageLink,
  getExternalUrl,
  ISLAND_CARD_LINK_ROWS,
  formatRelative,
} from "./kg-graph-model";
import { GraphStats } from "./kg-graph-stats";
import {
  type CanvasTheme,
  type NodeType,
  communityColor,
  NODE_STYLES,
} from "./kg-graph-theme";

export interface GraphCardScene {
  readonly brainMap: BrainMap | null | undefined;
  readonly isFiltered: boolean;
  readonly updatedAt: string | undefined;
  readonly selectedNode: GraphNode | null;
  readonly openIslandCard: DrawnIsland | undefined;
  readonly neighbors: GraphNode[];
  readonly renderNodeRow: (n: GraphNode, trailing?: ReactNode) => ReactElement;
  readonly islandTitle: (island: DrawnIsland, max: number) => string;
  readonly openIslandLinks: { island: DrawnIsland; links: number }[];
  readonly openIslandHubs: GraphNode[];
  readonly openIsland: (island: DrawnIsland) => void;
  readonly setHoveredIsland: Dispatch<SetStateAction<number | null>>;
  readonly canvas: CanvasTheme;
  readonly atomNodeCount: number;
  readonly links: GraphLink[];
  readonly visibleClusterCount: number | null;
  readonly atomKindCounts: [NodeType, number][];
  readonly communityMode: boolean;
  readonly linkedKindCounts: [NodeType, number][];
  readonly topHubs: { node: GraphNode; degree: number }[];
  readonly visibleClusters: DrawnIsland[];
  readonly selectNodeById: (id: string) => void;
}

export function graphCardBody(scene: GraphCardScene): ReactElement {
  const {
    brainMap,
    isFiltered,
    updatedAt,
    selectedNode,
    openIslandCard,
    neighbors,
    renderNodeRow,
    islandTitle,
    openIslandLinks,
    openIslandHubs,
    openIsland,
    setHoveredIsland,
    canvas,
    atomNodeCount,
    links,
    visibleClusterCount,
    atomKindCounts,
    communityMode,
    linkedKindCounts,
    topHubs,
    visibleClusters,
    selectNodeById,
  } = scene;
  return (
    <AnimatePresence mode="wait">
      <motion.div
        key={
          selectedNode
            ? selectedNode.id
            : openIslandCard
              ? `island:${openIslandCard.community}`
              : "insights"
        }
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.12 }}
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-5 pt-1"
      >
        {selectedNode ? (
          <>
            {/* The atom itself is one reading (body, tags, facts), so it is
                one child of the `gap-4` column and keeps its tighter internal
                rhythm. The sections under it are separate readings. */}
            <div>
              {selectedNode.atom ? (
                <>
                  <p className="mb-2.5 text-sm leading-relaxed text-text-primary line-clamp-[10]">
                    {selectedNode.atom.body}
                  </p>

                  {(() => {
                    const tags = readableTags(selectedNode.atom.tags);
                    if (tags.length === 0) return null;
                    return (
                      <div className="mb-2.5 flex flex-wrap gap-1">
                        {tags.map((tag) => (
                          <Badge
                            key={tag}
                            variant="secondary"
                            className="font-mono text-2xs"
                          >
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    );
                  })()}

                  {/**
                   * No `Status: live` row: it is the absence of a reading.
                   * A revert is an exception, so it is a banner, not a row.
                   */}
                  <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5 text-xs">
                    {selectedNode.atom.issueId && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-text-tertiary">Issue</dt>
                        <dd className="truncate font-mono text-text-secondary">
                          {selectedNode.atom.issueId}
                        </dd>
                      </div>
                    )}
                    <div className="flex justify-between gap-2">
                      <dt className="text-text-tertiary">Confidence</dt>
                      <dd className="font-mono tabular-nums text-text-secondary">
                        {(selectedNode.atom.confidence * 100).toFixed(0)}%
                      </dd>
                    </div>
                  </dl>

                  {selectedNode.atom.reverted && (
                    <div className="mt-2.5 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5">
                      <p className="text-xs font-medium text-destructive">
                        Reverted: no longer served to agents
                      </p>
                    </div>
                  )}

                  {(() => {
                    const link = getKindPageLink(selectedNode.atom);
                    if (!link) return null;
                    // It goes somewhere, so it is a link, not a bordered button.
                    return (
                      <Button
                        variant="link"
                        size="sm"
                        className="mt-2.5"
                        asChild
                      >
                        <Link to={link.to}>
                          {link.label}
                          <ArrowUpRight className="!size-3" />
                        </Link>
                      </Button>
                    );
                  })()}
                </>
              ) : (
                <div className="space-y-2">
                  <p className="font-mono text-sm text-text-primary">
                    {selectedNode.label}
                  </p>
                  <p className="text-xs text-text-tertiary">
                    {selectedNode.nodeType === "pr"
                      ? "Linked pull request"
                      : "Linked Figma design"}
                  </p>
                  {(() => {
                    const url = getExternalUrl(
                      selectedNode.id,
                      selectedNode.nodeType as "pr" | "figma",
                    );
                    if (!url) return null;
                    return (
                      <Button variant="link" size="sm" asChild>
                        <a href={url} target="_blank" rel="noopener noreferrer">
                          Open{" "}
                          {selectedNode.nodeType === "pr" ? "PR" : "design"}
                          <ArrowUpRight className="!size-3" />
                        </a>
                      </Button>
                    );
                  })()}
                </div>
              )}
            </div>

            {/* Clickable; jumps the view to the neighbour. The count is in the
                subtitle, not the heading, so it can be scanned. */}
            <DrawerSection
              title="Connections"
              subtitle={
                neighbors.length === 0
                  ? "Nothing links to this item yet"
                  : `${neighbors.length} ${neighbors.length === 1 ? "item" : "items"}`
              }
            >
              {neighbors.length > 0 && (
                <div className="-mx-2">
                  {neighbors.map((n) => renderNodeRow(n))}
                </div>
              )}
            </DrawerSection>
          </>
        ) : openIslandCard ? (
          <>
            {/* An island's own card: what it is, who holds it together, and
                which islands it leans on, as rows you can open. */}
            <div>
              <h3 className="line-clamp-2 text-sm font-medium leading-snug text-text-primary">
                {islandTitle(openIslandCard, 80)}
              </h3>
              <p className="mt-1 text-xs text-text-tertiary">
                {openIslandCard.nodeIds.length.toLocaleString()}{" "}
                {openIslandCard.nodeIds.length === 1 ? "item" : "items"}
                {openIslandLinks.length > 0 &&
                  ` · linked to ${openIslandLinks.length} cluster${openIslandLinks.length === 1 ? "" : "s"}`}
              </p>
            </div>

            {openIslandHubs.length > 0 && (
              <DrawerSection title="Most connected here">
                <div className="-mx-2">
                  {openIslandHubs.map((node) =>
                    renderNodeRow(
                      node,
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-text-tertiary">
                        {node.degree}
                      </span>,
                    ),
                  )}
                </div>
              </DrawerSection>
            )}

            {openIslandLinks.length > 0 && (
              <DrawerSection
                title="Leans on"
                subtitle="The clusters it links to most"
              >
                <div className="-mx-2">
                  {openIslandLinks
                    .slice(0, ISLAND_CARD_LINK_ROWS)
                    .map(({ island, links: count }) => (
                      <button
                        key={island.community}
                        type="button"
                        onClick={() => openIsland(island)}
                        onMouseEnter={() => setHoveredIsland(island.community)}
                        onMouseLeave={() => setHoveredIsland(null)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-neutral-100/60"
                      >
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{
                            backgroundColor: communityColor(
                              island.rank,
                              canvas.isDark,
                            ),
                          }}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">
                          {islandTitle(island, 60)}
                        </span>
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-text-tertiary">
                          {count}
                        </span>
                      </button>
                    ))}
                </div>
              </DrawerSection>
            )}
          </>
        ) : (
          <>
            {/* The insights open on the brain's state, not its size:
                the size is the pill beside search. Under `xl` that pill
                is hidden, so the counts come here instead. */}
            <div className="text-xs leading-relaxed text-text-tertiary">
              <p className="xl:hidden">
                <GraphStats
                  atoms={atomNodeCount}
                  links={links.length}
                  clusters={visibleClusterCount}
                />
              </p>
              <p>
                {/* `reinforcedPct` is a property of the whole brain (the share
                    of atoms touched again after they were written). Unlike the
                    cluster count it cannot be re-derived here: the rule lives
                    in the backend and `createdAt` is optional on the wire. So
                    it shows for the whole brain and hides when filtered. */}
                {brainMap && !isFiltered && (
                  <span className="whitespace-nowrap">
                    {Math.round(brainMap.reinforcedPct * 100)}% reinforced
                  </span>
                )}
                {brainMap && !isFiltered && updatedAt && " · "}
                {updatedAt && (
                  <span className="whitespace-nowrap">
                    Updated {formatRelative(updatedAt)}
                  </span>
                )}
              </p>
            </div>

            {/* A breakdown, and a colour key only when the canvas paints by
                kind (no brain map); with islands the canvas paints by cluster
                and kind colours would key nothing on the map. */}
            <DrawerSection title="Kinds">
              <div className="flex flex-col gap-1.5">
                {atomKindCounts.map(([type, count]) => (
                  <div key={type} className="flex items-center gap-2 text-xs">
                    {!communityMode && (
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: canvas.nodePalette[type],
                        }}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate text-text-secondary">
                      {NODE_STYLES[type].label}
                    </span>
                    {/* `tabular-nums`: a column of counts has to align. */}
                    <span className="shrink-0 font-mono text-2xs tabular-nums text-text-tertiary">
                      {count.toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
            </DrawerSection>

            {/* The external tier gets its own key. These dots are on the
                canvas but are not kinds of knowledge: an atom merely points at
                a pull request. The subtitle says so, and these counts are not
                added to "Atoms" above. */}
            {linkedKindCounts.length > 0 && (
              <DrawerSection
                title="Linked"
                subtitle="Pointed at by an item, not stored as one"
              >
                <div className="flex flex-col gap-1.5">
                  {linkedKindCounts.map(([type, count]) => (
                    <div key={type} className="flex items-center gap-2 text-xs">
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: communityMode
                            ? communityColor(undefined, canvas.isDark)
                            : canvas.nodePalette[type],
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate text-text-secondary">
                        {NODE_STYLES[type].label}
                      </span>
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-text-tertiary">
                        {count.toLocaleString()}
                      </span>
                    </div>
                  ))}
                </div>
              </DrawerSection>
            )}

            {topHubs.length > 0 && (
              <DrawerSection
                title="Most connected"
                subtitle="The items the rest of the brain hangs off"
              >
                <div className="-mx-2">
                  {topHubs.map(({ node, degree }) =>
                    renderNodeRow(
                      node,
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-text-tertiary">
                        {degree}
                      </span>,
                    ),
                  )}
                </div>
              </DrawerSection>
            )}

            {visibleClusters.length > 0 && (
              <DrawerSection
                title="Clusters"
                /* The list stops at `PANEL_CLUSTER_ROWS` while the canvas
                   draws every island, so the subtitle admits the gap. Both
                   halves count the same graph the rest of the panel does. */
                subtitle={
                  visibleClusterCount !== null &&
                  visibleClusterCount > visibleClusters.length
                    ? `The ${visibleClusters.length} largest of ${visibleClusterCount.toLocaleString()}`
                    : undefined
                }
              >
                <div className="-mx-2">
                  {visibleClusters.map((island) => (
                    <button
                      key={island.community}
                      type="button"
                      /* A row flies to its island and lights it while
                         hovered. */
                      onClick={() => openIsland(island)}
                      onMouseEnter={() => setHoveredIsland(island.community)}
                      onMouseLeave={() => setHoveredIsland(null)}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-neutral-100/60"
                    >
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: communityColor(
                            island.rank,
                            canvas.isDark,
                          ),
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">
                        {/* Cluster labels come off the brain map as raw atom
                            bodies wearing their markdown, so they get the
                            same treatment as the canvas labels. */}
                        {islandTitle(island, 34)}
                      </span>
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-text-tertiary">
                        {island.nodeIds.length}
                      </span>
                    </button>
                  ))}
                </div>
              </DrawerSection>
            )}

            {brainMap && brainMap.surprises.length > 0 && (
              <DrawerSection
                title="Unexpected links"
                subtitle="Two clusters that turned out to touch"
              >
                {/**
                 * A pair you can open: each row selects the first atom, which
                 * lights the edge to the second on the canvas.
                 *
                 * `text-chart-4`, not `text-amber-500`: the canvas paints these
                 * edges in amber and the token is the mode-aware version of
                 * that hue.
                 */}
                <div className="-mx-2">
                  {brainMap.surprises.map((s) => (
                    <button
                      key={`${s.aId}-${s.bId}`}
                      type="button"
                      onClick={() => selectNodeById(s.aId)}
                      className="flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-neutral-100/60"
                    >
                      {/* `atomTitle`, as the cluster rows: these titles are raw
                          atom bodies too. */}
                      <span className="truncate text-xs text-text-secondary">
                        {atomTitle(s.aTitle, 60)}
                      </span>
                      <span className="flex min-w-0 items-baseline gap-1 text-xs text-text-tertiary">
                        <span className="shrink-0 text-chart-4">↔</span>
                        <span className="truncate">
                          {atomTitle(s.bTitle, 60)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </DrawerSection>
            )}
          </>
        )}
      </motion.div>
    </AnimatePresence>
  );
}
