import { useMemo } from "react";

import { useKnowledgeItems, useSkills } from "@/components/km/api";
import { inPlace, mergeRules, tabKind } from "@/components/km/manager";
import { countSkills } from "@/components/km/skills";
import type { PlaceTabId } from "@/components/navigation/places";

/** A tab's count, where the tab has one number to show. */
export type PlaceCounts = Partial<Record<PlaceTabId, number>>;

/**
 * The Knowledge tabs' counts, in the project the picker holds: rules and
 * notes as the sidebar counts them (`mergeRules`), skills by name as every
 * "N skills" does (`countSkills`). Tools has no count: its page measures what
 * each agent loads, not a list of tools. A count is missing until its data
 * has loaded, so a tab never shows a 0 that is not true.
 */
export function useKnowledgeCounts(project: string | null): PlaceCounts {
  const items = useKnowledgeItems();
  const skills = useSkills();
  return useMemo(() => {
    const counts: PlaceCounts = {};
    if (items.data) {
      const { rules: all, places } = mergeRules(items.data);
      const merged = all.filter(
        (rule) => project === null || inPlace(rule, project),
      );
      let learnings = 0;
      let rules = 0;
      let notes = 0;
      for (const rule of merged) {
        const kind = tabKind(rule, places);
        if (kind === "harbor") learnings += 1;
        else if (kind === "files") rules += 1;
        else if (kind === "notes") notes += 1;
      }
      counts.learnings = learnings;
      counts.rules = rules;
      counts.notes = notes;
    }
    if (skills.data) {
      counts.skills = countSkills(
        skills.data.filter(
          (skill) =>
            project === null ||
            skill.repoId === null ||
            skill.repoId === project,
        ),
      );
    }
    return counts;
  }, [items.data, skills.data, project]);
}
