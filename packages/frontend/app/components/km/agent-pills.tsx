/**
 * Who knows a rule, as the agents' 14px logos: Claude's, Cursor's, "+2".
 * When every agent on this Mac knows it, it says "Everyone". The names ride on
 * the whole group, as its accessible name and its tooltip ("Known by Claude
 * Code, Cursor"), so the dense row stays one line. No fill: it is row meta,
 * 12px and tertiary like the rest of it, except "Everyone", which is green.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "./agent-logo";
import { AGENTS } from "./model";

const PILL =
  "inline-flex h-[18px] items-center gap-1 whitespace-nowrap text-xs leading-none text-text-tertiary";

export function AgentPills({
  readers,
  agents,
  max = 2,
  className,
}: {
  /** Who gets it. */
  readers: readonly AgentId[];
  /** The agents on this Mac, in the app's order. */
  agents: readonly AgentId[];
  /** Names shown before "+N". */
  max?: number;
  className?: string;
}): React.ReactElement {
  const known = agents.filter((id) => readers.includes(id));
  const everyone = agents.length > 1 && known.length === agents.length;
  const words = everyone
    ? "Every agent knows it"
    : known.length === 0
      ? "No agent knows it yet"
      : `Known by ${known.map((id) => AGENTS[id].name).join(", ")}`;
  const shown = known.slice(0, max);
  const more = known.length - shown.length;
  return (
    <span
      title={words}
      aria-label={words}
      role="img"
      className={cn("inline-flex items-center gap-1.5", className)}
    >
      {everyone ? (
        // Every agent knows it: done and shared, so a green badge with its
        // word, never a dot (decided 2026-12-09).
        <span
          className={cn(
            PILL,
            "rounded-md bg-status-success/15 px-1.5 font-medium text-status-success",
          )}
        >
          Everyone
        </span>
      ) : known.length === 0 ? (
        <span className={cn(PILL, "text-text-disabled")}>Nobody yet</span>
      ) : (
        <>
          {shown.map((id) => (
            <AgentLogo key={id} id={id} size={14} />
          ))}
          {more > 0 && <span className={PILL}>+{more}</span>}
        </>
      )}
    </span>
  );
}

/**
 * Who knows a rule, at a glance: every agent found on this Mac as its 14px
 * logo, in the app's order, always in the same spot. The agents that read
 * it are drawn in full; the ones that don't are faded, so "who knows this"
 * shows without opening the rule. The words ride on the group.
 */
export function AgentReach({
  readers,
  agents,
  className,
}: {
  /** Who gets it. */
  readers: readonly AgentId[];
  /** The agents on this Mac, in the app's order. */
  agents: readonly AgentId[];
  className?: string;
}): React.ReactElement {
  const known = agents.filter((id) => readers.includes(id));
  const missing = agents.filter((id) => !readers.includes(id));
  const names = (ids: readonly AgentId[]): string =>
    ids.map((id) => AGENTS[id].name).join(", ");
  const words =
    missing.length === 0
      ? "Every agent reads it"
      : known.length === 0
        ? "No agent reads it yet"
        : `Read by ${names(known)}. Not by ${names(missing)}.`;
  return (
    <span
      title={words}
      aria-label={words}
      role="img"
      className={cn("inline-flex flex-none items-center gap-1", className)}
    >
      {agents.map((id) => {
        const reads = readers.includes(id);
        return (
          <span
            key={id}
            data-reads={reads ? "" : undefined}
            className="relative inline-flex"
          >
            {/* Not read: a quarter-strength grey logo with a slash through
                it, so "not read" never rests on opacity alone. */}
            <AgentLogo
              id={id}
              size={14}
              className={cn(!reads && "opacity-25 grayscale")}
            />
            {!reads && (
              <span
                aria-hidden
                className="pointer-events-none absolute left-1/2 top-1/2 h-px w-[18px] -translate-x-1/2 -translate-y-1/2 -rotate-45 rounded-full bg-text-tertiary"
              />
            )}
          </span>
        );
      })}
    </span>
  );
}

/**
 * Who reads something, in words anyone can read at a glance: "All 4 agents",
 * "Claude Code only", "Claude Code and Cursor", or "No agent". One quiet
 * chip instead of a row of tiny logos (first-time audit, 2026-12-07).
 */
export function readersWords(
  readers: readonly AgentId[],
  agents: readonly AgentId[],
): string {
  const known = agents.filter((id) => readers.includes(id));
  if (known.length === 0) return "No agent";
  if (agents.length > 1 && known.length === agents.length) {
    return agents.length === 2 ? "Both agents" : `All ${agents.length} agents`;
  }
  const names = known.map((id) => AGENTS[id].name);
  if (names.length === 1) return `${names[0]} only`;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function AgentChip({
  readers,
  agents,
  className,
}: {
  readers: readonly AgentId[];
  agents: readonly AgentId[];
  className?: string;
}): React.ReactElement {
  const none = !agents.some((id) => readers.includes(id));
  return (
    <span
      data-testid="agent-chip"
      className={cn(
        "inline-flex h-6 flex-none items-center whitespace-nowrap rounded-md border border-border px-2 text-xs font-medium",
        none ? "text-text-tertiary" : "text-text-secondary",
        className,
      )}
    >
      {readersWords(readers, agents)}
    </span>
  );
}
