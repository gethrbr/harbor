import type {
  ContextScopeLevel,
  ConventionCategory,
} from "@/lib/api/conventions";

// Shared context-layer formatting helpers. Lifted out of `recommendations.tsx`
// so the routed-conflict card (`conflict-card.tsx`) and the inbox render scope
// labels through ONE source of truth. External links go through
// `@/lib/utils/safe-http-url`.

/**
 * Human scope label; falls back to the bare level when the name isn't
 * resolvable. The middle rung reads as a Space - see `useScopeVocabulary`
 * for why the noun moved while `spaceId` did not.
 */
export function scopeLabel(
  level: ContextScopeLevel,
  spaceName: string | null | undefined,
): string {
  if (level === "WORKSPACE") return "Workspace";
  return spaceName ? `Space: ${spaceName}` : "Space";
}

/**
 * The rule-category label, in the words a human reads. Shared so the
 * `CONFLICT_NEEDS_DECISION` notification row prints the same word as the
 * `/review` card without importing from a route's private folder.
 */
export const CATEGORY_LABEL: Record<ConventionCategory, string> = {
  CODING: "Coding",
  TESTING: "Testing",
  ARCHITECTURE: "Architecture",
  TOOLING: "Tooling",
  STYLE: "Style",
  WORKFLOW: "Workflow",
  OTHER: "General",
};
