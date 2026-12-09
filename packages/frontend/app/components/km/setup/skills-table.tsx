/**
 * Installed skills by place (Everywhere, each project, plugins) and agent:
 * how many, how many sat unused for 30 days, and a link to the Skills list
 * narrowed to them.
 */
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { AgentLogo } from "../agent-logo";
import { AGENTS } from "../model";
import { LIST_GRID, PAGE_GUTTER } from "../page-frame";
import { skillsPath } from "../paths";
import { plural } from "./parts";
import type { SkillPlace } from "./setup-model";

export function SkillsTable({
  places,
  agents,
}: {
  places: readonly SkillPlace[];
  agents: readonly AgentId[];
}): React.ReactElement {
  const columns = {
    gridTemplateColumns: `minmax(168px, 200px) repeat(${agents.length}, minmax(140px, 1fr)) 120px`,
  };
  if (places.length === 0) {
    return (
      <p
        className={cn(
          "border-b border-border/70 py-3 text-sm text-text-secondary",
          PAGE_GUTTER,
        )}
      >
        No skills installed for any agent on {thisComputer()}.
      </p>
    );
  }
  return (
    // Edge to edge, as every list: a rule between rows, no card around it.
    <div className="overflow-x-auto">
      <div role="table" aria-label="Installed skills, by place and agent">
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
          <span role="columnheader" className="sr-only">
            Open
          </span>
        </div>
        {places.map((place) => (
          <div
            key={place.id}
            role="row"
            className={cn(
              LIST_GRID,
              "border-b border-border/70 py-2 transition-colors duration-fast hover:bg-accent/40",
            )}
            style={columns}
          >
            <div role="rowheader" className="min-w-0">
              <p className="truncate text-sm text-text-primary">{place.name}</p>
              <p className="truncate text-xs leading-5 tabular-nums text-text-tertiary">
                {place.plugins !== undefined
                  ? `${plural(place.total, "skill")} from ${plural(place.plugins, "plugin")}`
                  : plural(place.total, "skill")}
              </p>
            </div>
            {agents.map((agent) => {
              const here = place.byAgent.find((a) => a.agent === agent);
              return (
                <div
                  key={agent}
                  role="cell"
                  className="min-w-0 text-sm tabular-nums"
                >
                  {here ? (
                    <>
                      <span className="text-text-secondary">
                        {plural(here.skills, "skill")}
                      </span>
                      {here.unused > 0 && (
                        <span className="block text-xs leading-5 text-text-tertiary">
                          {here.unused.toLocaleString("en-US")} not used in 30
                          days
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="text-text-tertiary">None</span>
                  )}
                </div>
              );
            })}
            <div role="cell" className="justify-self-end">
              <Button
                asChild
                variant="ghost"
                size="sm"
                className="-mr-2.5 h-7 px-2.5 text-xs"
              >
                <Link
                  to={skillsPath({
                    repoId: place.repoId,
                    agent:
                      place.byAgent.length === 1
                        ? place.byAgent[0].agent
                        : null,
                  })}
                >
                  See them
                </Link>
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
