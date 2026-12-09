/**
 * The agents at a glance, above the things to fix: one tile per agent with
 * how many of your rules it reads and a thin bar for it. A tile turns amber
 * only where the agent misses rules, and opens that agent's fix (or its page
 * when nothing is missing). Replaces six repeated rows of "Give what it
 * misses" (decided 2026-12-09: the page was too loud and too long).
 */
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";

import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "../agent-logo";
import { AGENTS } from "../model";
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
      title: `${name} reads ${count} of ${total} rules. ${statusLine(status)}.`,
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
  return (
    <section className="mb-5">
      <div className="mb-2 flex h-6 items-center gap-2">
        <h2 className="text-xs font-medium text-text-secondary">Your agents</h2>
        <span className="text-xs text-text-tertiary">
          {missing === 0
            ? "Every agent reads every rule."
            : `${missing} of ${list.length} miss some rules`}
        </span>
        <Link
          to={KM_PATHS.coverage}
          className={cn(
            "ml-auto inline-flex items-center gap-1 rounded text-xs text-text-tertiary transition-colors hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          Who gets what
          <ArrowRight aria-hidden className="size-3" />
        </Link>
      </div>
      <ul aria-label="Your agents" className="flex flex-wrap gap-2">
        {list.map((tile) => {
          const share = total > 0 ? Math.round((tile.reads / total) * 100) : 0;
          return (
            <li key={tile.agent} className="min-w-[140px] flex-1">
              <Link
                to={tile.to}
                aria-label={tile.label}
                title={tile.title}
                className={cn(
                  "group flex h-[68px] flex-col justify-between rounded-lg border border-border bg-card px-3 py-2.5 transition-colors duration-fast hover:border-foreground/20 hover:bg-accent/40",
                  KM_FOCUS,
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <AgentLogo id={tile.agent} size={14} />
                  <span className="truncate text-[13px] font-medium text-text-primary">
                    {AGENTS[tile.agent].name}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
                  >
                    <span
                      className={cn(
                        "block h-full rounded-full transition-[width] duration-base ease-apple",
                        tile.misses ? "bg-status-warning" : "bg-status-success",
                      )}
                      style={{ width: `${share}%` }}
                    />
                  </span>
                  <span
                    className={cn(
                      "flex-none text-xs tabular-nums",
                      tile.misses
                        ? "text-text-secondary"
                        : "text-text-tertiary",
                    )}
                  >
                    {tile.reads}
                    <span className="text-text-tertiary">/{total}</span>
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
