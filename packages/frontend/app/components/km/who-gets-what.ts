/**
 * Who gets what (KNOWLEDGE_UI_RESEARCH_PLAN, section 2): the rules files and
 * the skills down the side, the agents across, each cell "gets it" or
 * "misses". It is a view of `harbor instructions list <agent>` and
 * `harbor skills list <agent>`; its one action is the give those lists lead
 * to (`harbor instructions give <id> to <agent>|everyone`).
 */
import type {
  AgentId,
  KnowledgeItemView,
  SkillView,
} from "@/lib/api/knowledge-contract";

import { inPlace, kindOf, mergeRules, placeOf, readersOf } from "./manager";

/** One row of the grid: a rules file, Harbor's own rules, or a skill. */
export interface ReachRow {
  /** A rules file's path, `harbor`, or a skill's name (a plugin's name for its skills). */
  key: string;
  /** The place the row lives in: a project id, or `everywhere`. */
  place: string;
  /** How many rules (or skills) the row holds. */
  count: number;
  /** The agents that get it. */
  readers: AgentId[];
}

/** The row key for Harbor's own rules, which reach every agent. */
export const HARBOR_ROW = "harbor";

/**
 * The rules, one row per file they are written in, in the place picked (or
 * every place). Harbor's own rules are one row. Counted over the same merged
 * rules as Knowledge, so the totals here match its agent cards.
 */
export function ruleFileRows(
  items: readonly KnowledgeItemView[],
  agents: readonly AgentId[],
  place: string | null,
): ReachRow[] {
  const rows = new Map<string, ReachRow>();
  for (const item of items) {
    const kind = kindOf(item.source.kind);
    if (kind !== "files" && kind !== "harbor") continue;
    if (place !== null && !inPlace(item, place)) continue;
    const key = kind === "harbor" ? HARBOR_ROW : item.source.path;
    const row = rows.get(key) ?? {
      key,
      place: placeOf(item),
      count: 0,
      readers: [],
    };
    row.count += 1;
    for (const id of readersOf(item, agents)) {
      if (!row.readers.includes(id)) row.readers.push(id);
    }
    rows.set(key, row);
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      readers: agents.filter((id) => row.readers.includes(id)),
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** How many rules there are, and how many each agent gets: Knowledge's numbers. */
export function ruleReach(
  items: readonly KnowledgeItemView[],
  agents: readonly AgentId[],
  place: string | null,
): { total: number; byAgent: ReadonlyMap<AgentId, number> } {
  const rules = mergeRules(items).rules.filter((r) => {
    const kind = kindOf(r.source.kind);
    return (
      (kind === "files" || kind === "harbor") &&
      (place === null || inPlace(r, place))
    );
  });
  const byAgent = new Map<AgentId, number>(
    agents.map((id) => [
      id,
      rules.filter((r) => readersOf(r, agents).includes(id)).length,
    ]),
  );
  return { total: rules.length, byAgent };
}

/**
 * The skills, one row per skill (a plugin is one row for all its skills),
 * with the agents that have it. A skill each agent has its own copy of is one
 * row, read by each.
 */
export function skillRows(
  skills: readonly SkillView[],
  agents: readonly AgentId[],
  place: string | null,
): ReachRow[] {
  const rows = new Map<string, ReachRow & { names: Set<string> }>();
  for (const skill of skills) {
    const skillPlace = skill.repoId ?? "everywhere";
    if (place !== null && skillPlace !== place) continue;
    const key = skill.plugin
      ? `plugin:${skill.plugin}`
      : `${skillPlace}\u0000${skill.name}`;
    const row = rows.get(key) ?? {
      key,
      place: skillPlace,
      count: 0,
      readers: [],
      names: new Set<string>(),
    };
    row.names.add(skill.name);
    if (!row.readers.includes(skill.agent)) row.readers.push(skill.agent);
    rows.set(key, row);
  }
  return [...rows.values()]
    .map(({ names, ...row }) => ({
      ...row,
      count: names.size,
      readers: agents.filter((id) => row.readers.includes(id)),
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** A row some agent misses: the only rows "Only rows that differ" keeps. */
export function differs(row: ReachRow, agents: readonly AgentId[]): boolean {
  return agents.some((id) => !row.readers.includes(id));
}

/** A skill row's name: the skill's, or "posthog plugin" for a plugin's. */
export function skillRowName(key: string): string {
  if (key.startsWith("plugin:")) {
    return `${key.slice("plugin:".length).split("@")[0] ?? key} plugin`;
  }
  return key.split("\u0000")[1] ?? key;
}
