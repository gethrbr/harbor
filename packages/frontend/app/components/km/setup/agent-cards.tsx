/**
 * The top of Overview: one card per agent, with the rules it reads in total
 * and one status line (every rule everywhere, or where it misses some).
 * Each card opens that agent's page. An agent that misses rules gets its fix
 * on its row, the same one its Agents page leads with (fresh-eyes F5).
 */
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "../agent-logo";
import { NotConnectedWord } from "../connect-project";
import { AGENTS } from "../model";
import { KM_FOCUS } from "../parts";
import { needsPath } from "../paths";
import { agentPath, loudestGap } from "../where";
import { StateMark, plural, usedLine } from "./parts";
import {
  type AgentStatus,
  type SetupRow,
  statusLine,
  statusParts,
} from "./setup-model";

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

export function AgentCards({
  statuses,
  sessions,
  notConnected = new Set(),
  fixes = {},
}: {
  statuses: readonly AgentStatus[];
  sessions: Partial<Record<AgentId, number>> | null;
  /** Names of found projects: each gets a grey "Harbor off" where named. */
  notConnected?: ReadonlySet<string>;
  /** Each agent's fix for what it misses, shown on its row. */
  fixes?: Partial<Record<AgentId, AgentFix>>;
}): React.ReactElement {
  // The landing mock's table (AppShot `as__rows li`): the agent, how many
  // rules it reads, where it misses some, then its fix. The rows share one
  // grid (subgrid), so the columns line up whatever the fix is called.
  // Beside the decision pane the list is narrow, so how much an agent was
  // used is said on hover and on its Agents page, not in a column (F5).
  return (
    <ul
      aria-label="Your agents"
      className="grid grid-cols-[minmax(110px,170px)_max-content_minmax(0,1fr)_auto]"
    >
      {statuses.map((status) => {
        const used = usedLine(sessions?.[status.agent] ?? null);
        const fix = fixes[status.agent];
        const name = AGENTS[status.agent].name;
        // The row opens the agent's page; its fix sits beside the link, not
        // in it, so the two never nest.
        return (
          <li
            key={status.agent}
            // At least 44px, taller when the status needs two lines: beside
            // the decision pane one line cut it to "Misses rul..." (2026-12-09).
            className="col-span-full grid min-h-[44px] grid-cols-subgrid items-center gap-x-4 border-b border-border/70 py-1.5 pr-8 transition-colors hover:bg-accent/40"
          >
            <Link
              to={agentPath(status.agent)}
              title={used ? `${name}: ${used}` : undefined}
              className={cn(
                "col-span-3 grid h-full grid-cols-subgrid items-center gap-x-4 pl-8 text-sm text-text-secondary",
                KM_FOCUS,
              )}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <AgentLogo id={status.agent} size={14} />
                <span className="truncate text-text-primary">{name}</span>
              </span>
              <span className="whitespace-nowrap tabular-nums">
                Reads {plural(status.rules, "rule")}
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-text-tertiary">
                <StateMark
                  state={status.allClear ? "clear" : "missing"}
                  className="size-3.5 flex-none"
                />
                <StatusText status={status} notConnected={notConnected} />
              </span>
            </Link>
            {fix ? (
              // Quiet: one of up to four on the page, none the page's one
              // main step. The agent is named at the row's start.
              <Button
                asChild
                variant="outline"
                size="sm"
                className="h-7 justify-self-end rounded-md px-2.5 text-xs font-medium"
              >
                <Link to={fix.to} aria-label={fix.label}>
                  {fix.short}
                </Link>
              </Button>
            ) : (
              <span />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * "Misses rules in myhealth Harbor off": the status line, with a grey
 * "Harbor off" after each found project it names, so a gap there never
 * reads as Harbor working there. The plain line is its accessible name.
 */
function StatusText({
  status,
  notConnected,
}: {
  status: AgentStatus;
  notConnected: ReadonlySet<string>;
}): React.ReactElement {
  const { lead, places, more } = statusParts(status);
  return (
    <span className="line-clamp-2 leading-5" title={statusLine(status)}>
      {lead}
      {places.map((place, at) => (
        <span key={place}>
          {at === 0
            ? " "
            : at === places.length - 1 && more === 0
              ? " and "
              : ", "}
          {place}
          {notConnected.has(place) ? (
            <>
              {" "}
              <NotConnectedWord connected={false} />
            </>
          ) : null}
        </span>
      ))}
      {more > 0 ? ` and ${more} more` : null}
    </span>
  );
}
