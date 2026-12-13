/**
 * The agents at a glance, above the things to fix: one quiet link per agent
 * with how many of your rules it reads. An amber dot marks one that misses
 * rules; the link opens that agent's fix (or its page when nothing is
 * missing). Replaces six repeated rows of "Give what it
 * misses" (decided 2026-12-09: the page was too loud and too long).
 */
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";

import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "../agent-logo";
import { AGENTS } from "../model";
import { PAGE_GUTTER } from "../page-frame";
import { KM_FOCUS } from "../parts";
import { KM_PATHS } from "../paths";
import { agentPath } from "../where";
import type { AgentFix } from "./agent-cards";
import { type AgentStatus, statusLine } from "./setup-model";

/** One agent's tile: what it reads of the total, and where it goes. */
interface StripTile {
  agent: AgentId;
  reads: number;
  misses: boolean;
  to: string;
  label: string;
  title: string;
}

function tiles(
  statuses: readonly AgentStatus[],
  reads: ReadonlyMap<AgentId, number>,
  total: number,
  fixes: Partial<Record<AgentId, AgentFix>>,
): StripTile[] {
  return statuses.map((status): StripTile => {
    const name = AGENTS[status.agent].name;
    const count = reads.get(status.agent) ?? 0;
    const fix = fixes[status.agent];
    const misses = !status.allClear;
    return {
      agent: status.agent,
      reads: count,
      misses,
      to: misses && fix ? fix.to : agentPath(status.agent),
      // The link's name is what it does; the hover says the numbers.
      label: misses && fix ? fix.label : `${name}: ${statusLine(status)}`,
      // The hover says what the numbers and the dot mean, then the fix.
      title: misses
        ? `${name} reads ${count} of your ${total} rules and misses ${total - count}: ${statusLine(status)}. ${fix ? `Click to ${fix.label.charAt(0).toLowerCase()}${fix.label.slice(1)}.` : ""}`.trim()
        : `${name} reads all ${total} of your rules.`,
    };
  });
}

export function AgentStrip({
  statuses,
  reads,
  total,
  fixes = {},
}: {
  statuses: readonly AgentStatus[];
  /** Rules each agent reads, counted as Who gets what counts them. */
  reads: ReadonlyMap<AgentId, number>;
  /** Every rule in a rules file or in Harbor. */
  total: number;
  fixes?: Partial<Record<AgentId, AgentFix>>;
}): React.ReactElement {
  const list = tiles(statuses, reads, total, fixes);
  const missing = list.filter((t) => t.misses).length;
  // One quiet row, not six tiles (2026-12-12 page pass: the stats are
  // inline numbers, the list under them is the page). Each agent is a ghost
  // link: its logo, its name and what it reads of the total ("84 of 181
  // rules" says it misses some; no dot beside it), and its hover says more.
  return (
    <section className="mb-1">
      <div className={cn("flex h-11 items-end gap-2 pb-2", PAGE_GUTTER)}>
        <h2 className="text-xs font-medium text-text-tertiary">Your agents</h2>
        <span className="text-2xs text-text-tertiary">
          {missing === 0
            ? "Every agent reads every rule."
            : `${missing} of ${list.length} miss some rules`}
        </span>
        <Link
          to={KM_PATHS.coverage}
          className={cn(
            "ml-auto inline-flex items-center gap-1 rounded text-2xs text-text-tertiary transition-colors hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          Who gets what
          <ArrowRight aria-hidden className="size-3" />
        </Link>
      </div>
      <ul
        aria-label="Your agents"
        className="flex flex-wrap items-center gap-1 px-2"
      >
        {list.map((tile) => (
          <li key={tile.agent}>
            <Link
              to={tile.to}
              aria-label={tile.label}
              title={tile.title}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-text-secondary transition-colors duration-fast hover:bg-accent hover:text-text-primary",
                KM_FOCUS,
              )}
            >
              <AgentLogo id={tile.agent} size={14} />
              <span className="font-medium">{AGENTS[tile.agent].name}</span>
              <span
                data-num
                className="text-2xs tabular-nums text-text-tertiary"
              >
                {tile.reads} of {total} rules
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
