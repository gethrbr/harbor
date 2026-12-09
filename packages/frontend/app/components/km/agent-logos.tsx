/**
 * The landing mock's "Given to" cell (AppShot `as__agents`): every agent's
 * logo at 13px, 5px apart, the ones that do not have it faded. Shared by the
 * Instructions, Memory and Skills tables.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "./agent-logo";
import { AGENTS } from "./model";

/**
 * Every agent's logo, the ones that do not read it faded (the mock's
 * `as__agents`). One label says who does, for screen readers; each logo says
 * on hover whether that agent reads it (blank-user test F10, 2026-12-07: four
 * small logos with no names read as decoration).
 */
export function AgentLogos({
  readers,
  agents,
  nothing = false,
}: {
  readers: readonly AgentId[];
  agents: readonly AgentId[];
  /** There is nothing to read (a project with no rules): every logo is unlit. */
  nothing?: boolean;
}): React.ReactElement {
  const has = new Set(nothing ? [] : readers);
  const names = agents.filter((id) => has.has(id)).map((id) => AGENTS[id].name);
  const words = nothing
    ? "Nothing here for agents to read"
    : names.length === 0
      ? "No agent reads it"
      : names.length === agents.length
        ? `Every agent reads it`
        : `Read by ${names.join(", ")}`;
  return (
    <span
      role="img"
      aria-label={words}
      className="inline-flex items-center gap-[5px]"
    >
      {agents.map((id) => (
        <span
          key={id}
          title={
            nothing
              ? `Nothing here for ${AGENTS[id].name} to read`
              : `${AGENTS[id].name} ${has.has(id) ? "reads it" : "doesn't read it"}`
          }
          className="inline-flex"
        >
          {/* Lit: the logo in full. Unlit: a grey ghost of it, far enough
              down that a row's readers show at a glance. */}
          <AgentLogo
            id={id}
            size={14}
            className={cn(
              "size-[13px]",
              !has.has(id) && "opacity-20 grayscale",
            )}
          />
        </span>
      ))}
    </span>
  );
}
