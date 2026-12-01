/**
 * The row's `Space ▾` on `/review`, shared by the proposal rows
 * (`recommendations.tsx`) and the held how-to rows (`held-how-to-rows.tsx`),
 * so the two cannot draw the one control two ways.
 */
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ContextScopeLevel } from "@/lib/api/conventions";
import { cn } from "@/lib/utils";
import { useWorkspaceStore } from "@/stores/workspaces";

import { useScopeVocabulary } from "../_kb/scope-vocabulary";

/**
 * A scope the reviewer chose on the row, before approving it.
 *
 * Both fields move together, always: a
 * `spaceId` written without a `scopeLevel` is silent workspace-wide widening,
 * and the row's picker is a single control precisely so the pair cannot be set
 * half-way. It is held un-written until Approve: a PENDING row's scope is a
 * proposal, and nothing about it is committed before the approval gate.
 */
export interface ScopeOverride {
  readonly scopeLevel: ContextScopeLevel;
  readonly spaceId: string | null;
}

/** The `Space ▾` value for the workspace rung (a `spaceId` can't stand in). */
const WORKSPACE_OPTION = "__workspace__";

/**
 * The row's `Space ▾` control.
 *
 * One control, both fields. A `spaceId` without a `scopeLevel` would be a
 * silent workspace-wide widening, so picking a Space sets the pair together and
 * picking Workspace clears the id.
 *
 * Nothing is written until Approve: a pending row's scope is a proposal, and
 * no endpoint moves one.
 *
 * Falls back to the plain label when the workspace has no Spaces.
 */
export function RowScopePicker({
  value,
  retargeted,
  onChange,
  headline,
  fallback,
  spaceOnly = false,
}: {
  value: ScopeOverride;
  /** Has the reviewer moved this row off the scope it arrived with? */
  retargeted: boolean;
  onChange: (next: ScopeOverride) => void;
  headline: string;
  /** The plain label, for a workspace with no Spaces to pick between. */
  fallback: React.ReactNode;
  /**
   * Spaces only, no Workspace entry: a how-to always lives in one Space
   * (used by Review's held how-to rows).
   */
  spaceOnly?: boolean;
}): React.ReactElement {
  const spaces = useWorkspaceStore((s) => s.activeWorkspace?.spaces ?? []);
  const vocabulary = useScopeVocabulary();

  if (spaces.length === 0) return <>{fallback}</>;
  // A Space this list does not name would draw an empty trigger; its plain
  // label says more than a picker that cannot show its own value.
  if (spaceOnly && !spaces.some((space) => space.id === value.spaceId)) {
    return <>{fallback}</>;
  }

  const selected =
    value.scopeLevel === "PROJECT" && value.spaceId
      ? value.spaceId
      : WORKSPACE_OPTION;

  return (
    <Select
      value={selected}
      onValueChange={(next) =>
        onChange(
          next === WORKSPACE_OPTION
            ? { scopeLevel: "WORKSPACE", spaceId: null }
            : { scopeLevel: "PROJECT", spaceId: next },
        )
      }
    >
      <SelectTrigger
        aria-label={`Scope for ${headline}`}
        // A plain value in the column until the row is hovered: the capsule's
        // border and chevron arrive with row hover or trigger focus, and
        // `-ml-2.5` undoes the capsule padding so the text sits on the column
        // edge. A moved row keeps its tint at rest, since every row has a
        // scope and the tint marks the one the reviewer changed.
        className={cn(
          "-ml-2.5 h-7 w-auto max-w-full gap-1 whitespace-nowrap rounded-lg px-2.5 text-sm shadow-none",
          "transition-[background-color,border-color,color,transform] duration-press ease-apple",
          "active:scale-[0.97] motion-reduce:active:scale-100",
          "[&>span]:truncate",
          retargeted
            ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
            : cn(
                "border-transparent bg-transparent text-text-secondary [&>svg]:opacity-0",
                "group-hover:border-border group-hover:[&>svg]:opacity-50",
                "hover:bg-card hover:text-text-primary",
                "focus-visible:border-border focus-visible:[&>svg]:opacity-50",
                "data-[state=open]:border-border data-[state=open]:[&>svg]:opacity-50",
              ),
        )}
      >
        <SelectValue placeholder={vocabulary.midPlaceholder} />
      </SelectTrigger>
      <SelectContent>
        {!spaceOnly && (
          <SelectItem value={WORKSPACE_OPTION}>
            {vocabulary.levelLabel("WORKSPACE")}
          </SelectItem>
        )}
        {spaces.map((space) => (
          <SelectItem key={space.id} value={space.id}>
            {space.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
