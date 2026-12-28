import { useMemo } from "react";

import { useKnowledgeItems } from "@/components/km/api";
import { inPlace, mergeRules } from "@/components/km/manager";
import type { PlaceTabId } from "@/components/navigation/places";

/** A tab's count, where the tab has one number to show. */
export type PlaceCounts = Partial<Record<PlaceTabId, number>>;

/**
 * The Vault tab's total count, in the project the picker holds: every merged
 * learning, rule, note, and skill in one calm number. Missing until data has
 * loaded so the tab never flashes 0.
 */
export function useKnowledgeCounts(project: string | null): PlaceCounts {
  const items = useKnowledgeItems();
  return useMemo(() => {
    const counts: PlaceCounts = {};
    if (items.data) {
      const { rules: all } = mergeRules(items.data);
      const merged = all.filter(
        (rule) => project === null || inPlace(rule, project),
      );
      counts.vault = merged.length;
    }
    return counts;
  }, [items.data, project]);
}
