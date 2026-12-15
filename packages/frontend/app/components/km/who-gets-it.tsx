/**
 * Who gets a rule, in words (KNOWLEDGE_UX_REDESIGN_PLAN, R2): "Every agent",
 * "Claude only", "Claude and Cursor", "Codex, Cursor and Copilot" or "No
 * agent". Every agent is green: done and shared. The rest is row meta,
 * tertiary like the row's other columns.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AGENTS } from "./model";

/** The short name a row has room for: "Claude", not "Claude Code". */
const SHORT: Record<AgentId, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "Copilot",
  gemini: "Gemini",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** "Claude", "Claude and Cursor", "Codex, Cursor and Copilot". */
function listed(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The words for who gets it, as the row says them. */
export function whoGetsIt(
  readers: readonly AgentId[],
  agents: readonly AgentId[],
): string {
  const known = agents.filter((id) => readers.includes(id));
  const [only] = known;
  if (only === undefined) return "No agent";
  if (agents.length > 1 && known.length === agents.length) return "Every agent";
  if (known.length === 1) return `${SHORT[only]} only`;
  return listed(known.map((id) => SHORT[id]));
}

export function WhoGetsIt({
  readers,
  agents,
  className,
}: {
  readers: readonly AgentId[];
  /** The agents on this Mac, in the app's order. */
  agents: readonly AgentId[];
  className?: string;
}): React.ReactElement {
  const words = whoGetsIt(readers, agents);
  const known = agents.filter((id) => readers.includes(id));
  const everyone = words === "Every agent";
  return (
    <span
      title={
        known.length > 0
          ? `Gets it: ${known.map((id) => AGENTS[id].name).join(", ")}`
          : "No agent gets it"
      }
      className={cn(
        "truncate text-xs",
        everyone ? "text-status-success" : "text-text-tertiary",
        className,
      )}
    >
      {words}
    </span>
  );
}
