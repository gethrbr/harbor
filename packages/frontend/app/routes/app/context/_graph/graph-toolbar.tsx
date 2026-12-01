/**
 * The lens controls for `/graph`: a pill that floats over the canvas.
 *
 * Centred, not cornered: the canvas already owns its corners (search at
 * top-left, the panel toggle at top-right, zoom at bottom-left). Counts are
 * not shown here; the info panel owns scale, so one quantity has one reading.
 */
import { ChevronDown } from "lucide-react";

import { SegmentedGroup } from "@/components/shared/segmented-group";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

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
    // The app's `.glass` class, so the pill matches the zoom, search and
    // Insights pills beside it. A long Space name can make it wider than a
    // phone, so it scrolls inside itself rather than pushing the page sideways.
    <div className="glass hide-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl p-1 [&>*]:shrink-0">
      {/* No colour lens: the graph is always coloured by cluster and the kind
          legend lives in the panel. */}
      <SegmentedGroup
        options={KIND_FILTERS.map((f) => ({ key: f.key, label: f.label }))}
        active={kind}
        onSelect={(key) => onKindChange(key as KindKey)}
        bare
      />
      <Divider />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">
            {selectedSpace ? selectedSpace.name : "All Spaces"}
            <ChevronDown className="!size-3 text-text-tertiary" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="w-[220px]">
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
              <span className="shrink-0 text-2xs text-text-tertiary">
                {space.hasManifest
                  ? space.atomCount?.toLocaleString()
                  : "No graph yet"}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function Divider(): React.ReactElement {
  return <span className="mx-0.5 h-4 w-px shrink-0 bg-border/70" />;
}
