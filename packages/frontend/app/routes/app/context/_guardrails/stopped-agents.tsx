/**
 * Which agents a guardrail stops: every agent Harbor is set up in on this
 * Mac. Claude Code, Codex, Cursor and Copilot each run Harbor's check before
 * a command (`preToolUse` in the CLI's providers), so one guardrail stops all
 * of them; the logos say so instead of leaving "your agents" to a guess.
 */
import { AgentLogo } from "@/components/km/agent-logo";
import { useSummary } from "@/components/km/api";
import { AGENTS } from "@/components/km/model";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

/** "Claude Code, Codex and Cursor". */
export function agentList(ids: readonly AgentId[]): string {
  const names = ids.map((id) => AGENTS[id].name);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The agents found on this Mac, or null until the scan answers. */
export function useStoppedAgents(): readonly AgentId[] | null {
  const { data } = useSummary();
  const agents = data?.agents ?? [];
  return agents.length > 0 ? agents : null;
}

/** Each agent as its logo and name, in one line. */
export function StoppedAgents({
  agents,
  lead,
  className,
}: {
  agents: readonly AgentId[];
  /** The words before the logos, e.g. "Every guardrail stops". */
  lead?: string;
  className?: string;
}): React.ReactElement {
  return (
    // A span, so the line can also sit inside the page's one quiet line.
    <span
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-tertiary",
        className,
      )}
      aria-label={`${lead ? `${lead} ` : ""}${agentList(agents)}`}
    >
      {lead ? <span aria-hidden="true">{lead}</span> : null}
      {agents.map((id) => (
        <span
          key={id}
          aria-hidden="true"
          className="inline-flex items-center gap-1.5 text-text-secondary"
        >
          <AgentLogo id={id} size={14} />
          {AGENTS[id].name}
        </span>
      ))}
    </span>
  );
}
