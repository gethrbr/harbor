/**
 * The setup matrix: a row per place (All projects, then each project), a
 * column per agent. Each cell says how many rules that agent reads there and,
 * for a gap, which file it skips. Clicking a cell opens exactly what it reads,
 * with the one way to fix a gap (`CellPane`).
 */
import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "../agent-logo";
import { NotConnectedWord } from "../connect-project";
import { AGENTS } from "../model";
import { LIST_GRID } from "../page-frame";
import { KM_FOCUS } from "../parts";
import { StateMark, hereLine, plural } from "./parts";
import type { SetupCell, SetupRow } from "./setup-model";

/** The row header's line: how much lives here, whoever reads it. */
export function spreadLine(row: SetupRow): string {
  const parts = [plural(row.rules, "rule")];
  if (row.notes > 0) parts.push(plural(row.notes, "memory", "memories"));
  if (row.skills > 0) parts.push(plural(row.skills, "skill"));
  return parts.join(", ");
}

function headline(cell: SetupCell, everywhere: boolean): string {
  switch (cell.state) {
    case "all":
      return `All ${plural(cell.rules, "rule")}`;
    case "gap":
      return cell.gap && cell.gap.missed === cell.gap.of && cell.rules === 0
        ? "No rules"
        : `${cell.rules} of ${plural((cell.gap?.of ?? 0) + cell.harborRules, "rule")}`;
    case "no-main":
    case "empty":
      return everywhere ? "Nothing to read" : "No rules here";
  }
}

/** A gap's short why: "Doesn't read CLAUDE.md", or null with no file to name. */
function missesLine(cell: SetupCell): string | null {
  const files = cell.gap?.files ?? [];
  if (files.length === 0) return null;
  if (files.length === 1) return `Doesn\u2019t read ${files[0].name}`;
  return `Doesn\u2019t read ${files[0].name} and ${files.length - 1} more`;
}

function Cell({
  cell,
  row,
  onOpen,
}: {
  cell: SetupCell;
  row: SetupRow;
  onOpen: () => void;
}): React.ReactElement {
  const everywhere = row.id === "everywhere";
  const name = AGENTS[cell.agent].name;
  const used = hereLine(cell.uses, everywhere);
  const misses = missesLine(cell);
  return (
    <div role="cell" className="min-w-0">
      <Button
        variant="ghost"
        onClick={onOpen}
        aria-label={`${name} in ${row.name}: ${headline(cell, everywhere)}. Show what it reads`}
        className={cn(
          // Two quiet lines; the amber mark alone says it misses rules. Pulled
          // left by its own padding, so its words sit under the column's name.
          "-ml-2 h-auto w-full min-w-0 flex-col items-start justify-start gap-0.5 whitespace-normal rounded-md px-2 py-1.5 text-left font-normal hover:bg-accent/40",
          KM_FOCUS,
        )}
      >
        <span className="flex items-center gap-1.5 text-sm tabular-nums text-text-secondary">
          <StateMark state={cell.state} />
          {headline(cell, everywhere)}
        </span>
        {(misses ?? used) && (
          <span
            className="line-clamp-2 text-xs leading-5 text-text-tertiary"
            title={misses ?? used ?? undefined}
          >
            {misses ?? used}
          </span>
        )}
      </Button>
    </div>
  );
}

export function SetupMatrix({
  rows,
  agents,
  onOpen,
  connected = null,
}: {
  rows: readonly SetupRow[];
  agents: readonly AgentId[];
  onOpen: (placeId: string, agent: AgentId) => void;
  /** Whether each project is connected, by id; null when the scan does not say. */
  connected?: ReadonlyMap<string, boolean> | null;
}): React.ReactElement {
  const columns = {
    gridTemplateColumns: `minmax(160px, 200px) repeat(${agents.length}, minmax(140px, 1fr))`,
  };
  return (
    // The landing mock's table (AppShot `as__head`, `as__rows li`): full
    // width, a rule between rows, no card around it.
    <div className="overflow-x-auto">
      <div role="table" aria-label="What each agent reads, by place">
        <div
          role="row"
          className={cn(LIST_GRID, "h-[34px] border-b border-border")}
          style={columns}
        >
          <span role="columnheader" className="text-xs text-text-tertiary">
            Place
          </span>
          {agents.map((agent) => (
            <span
              key={agent}
              role="columnheader"
              className="flex items-center gap-2 text-xs text-text-tertiary"
            >
              <AgentLogo id={agent} size={14} />
              {AGENTS[agent].name}
            </span>
          ))}
        </div>
        {rows.map((row) => (
          <div
            key={row.id}
            role="row"
            className={cn(LIST_GRID, "border-b border-border/70 py-1.5")}
            style={columns}
          >
            <div role="rowheader" className="min-w-0">
              {/* The name gives way, never the state: a long name is cut
                  while "Harbor off" stays whole. */}
              <p className="flex min-w-0 items-baseline gap-1.5 text-sm text-text-primary">
                <span className="truncate" title={row.name}>
                  {row.name}
                </span>
                <NotConnectedWord
                  connected={connected?.get(row.id)}
                  className="flex-none"
                />
              </p>
              <p
                className="line-clamp-2 text-xs leading-5 tabular-nums text-text-tertiary"
                title={spreadLine(row)}
              >
                {spreadLine(row)}
              </p>
            </div>
            {row.cells.map((cell) => (
              <Cell
                key={cell.agent}
                cell={cell}
                row={row}
                onOpen={() => onOpen(row.id, cell.agent)}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
