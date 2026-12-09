/**
 * The lens controls for `/graph`: a 44px view bar between the header and the
 * canvas, in the knowledge manager's look (kind tabs on the left, the Space
 * menu on the right). Counts are not shown here; the info panel owns scale,
 * so one quantity has one reading.
 */
import { ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { spacesShown } from "@/lib/spaces-shown";

import { KIND_FILTERS, type KindKey } from "./graph-filters";

/**
 * A space option knows whether it can draw anything. A space with no graph
 * is still listed (hiding it would leave a person wondering where it went) but
 * is disabled and says why.
 */
interface GraphSpace {
  id: string;
  name: string;
  /** `false` → nothing is in scope for this Space, so picking it draws nothing. */
  hasManifest: boolean;
  /**
   * Atoms whose scope reaches this Space, INCLUDING the workspace-wide ones -
   * the same pool a recall in that Space draws from, so this number and what an
   * agent receives cannot disagree. `null` when there are none.
   */
  atomCount: number | null;
}

export function GraphToolbar({
  kind,
  onKindChange,
  spaces,
  selectedSpaceId,
  onSpaceChange,
}: {
  kind: KindKey;
  onKindChange: (next: KindKey) => void;
  spaces: readonly GraphSpace[];
  selectedSpaceId: string | null;
  onSpaceChange: (next: string | null) => void;
}): React.ReactElement {
  const selectedSpace = spaces.find((p) => p.id === selectedSpaceId);

  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
      {/* No colour lens: the graph is always coloured by cluster and the kind
          legend lives in the panel. */}
      <Tabs value={kind} onValueChange={(key) => onKindChange(key as KindKey)}>
        <TabsList aria-label="Show" className="h-8">
          {KIND_FILTERS.map((filter) => (
            <TabsTrigger
              key={filter.key}
              value={filter.key}
              className="h-[26px] px-2.5 text-xs text-text-tertiary"
            >
              {filter.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {/* With one Space there is nothing to pick between (`spaces-shown.ts`). */}
      {spacesShown(spaces) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="ml-auto text-xs">
              {selectedSpace ? selectedSpace.name : "All Spaces"}
              <ChevronDown className="!size-3 text-text-tertiary" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[220px]">
            <DropdownMenuItem
              onClick={() => onSpaceChange(null)}
              className={!selectedSpaceId ? "bg-accent" : ""}
            >
              Whole workspace
            </DropdownMenuItem>
            {spaces.length > 0 && <DropdownMenuSeparator />}
            {spaces.map((space) => (
              <DropdownMenuItem
                key={space.id}
                disabled={!space.hasManifest}
                onClick={
                  space.hasManifest ? () => onSpaceChange(space.id) : undefined
                }
                className={selectedSpaceId === space.id ? "bg-accent" : ""}
              >
                <span className="min-w-0 flex-1 truncate">{space.name}</span>
                <span className="shrink-0 text-xs text-text-tertiary">
                  {space.hasManifest
                    ? space.atomCount?.toLocaleString()
                    : "No graph yet"}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
