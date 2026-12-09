/**
 * Each agent's one fix, the same one its Agents page leads with (fresh-eyes
 * F5). The To fix page's agents strip (`agent-strip.tsx`) links each tile to it.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";

import { AGENTS } from "../model";
import { needsPath } from "../paths";
import { agentPath, loudestGap } from "../where";
import type { SetupRow } from "./setup-model";

/** An agent's one fix: where it goes and what the button says. */
export interface AgentFix {
  /** Its full name, as its Agents page says it: "Give Cursor what it misses". */
  label: string;
  /** What the row's button shows, with the agent named at the row's start. */
  short: string;
  to: string;
}

/**
 * Each agent's fix for its loudest gap, as its Agents page offers it: the
 * gap's card in Needs you ("Give Cursor what it misses"), or else the rules it
 * misses in that place on its page ("Show what Cursor misses").
 */
export function agentFixes(
  rows: readonly SetupRow[],
  agents: readonly AgentId[],
  usage: Partial<Record<AgentId, number>> | null,
): Partial<Record<AgentId, AgentFix>> {
  const fixes: Partial<Record<AgentId, AgentFix>> = {};
  for (const agent of agents) {
    const places = rows.flatMap((row) => {
      const cell = row.cells.find((c) => c.agent === agent);
      return cell ? [{ row, cell }] : [];
    });
    const loud = loudestGap(places, usage);
    const gap = loud?.cell.gap;
    if (!loud || !gap) continue;
    const name = AGENTS[agent].name;
    fixes[agent] = gap.findingId
      ? {
          label: `Give ${name} what it misses`,
          short: "Give what it misses",
          to: needsPath(gap.findingId),
        }
      : {
          label: `Show what ${name} misses`,
          short: "Show what it misses",
          to: `${agentPath(agent)}?in=${encodeURIComponent(loud.row.id)}`,
        };
  }
  return fixes;
}
