/**
 * The landing mock's "Given to" cell (AppShot `as__agents`): every agent's
 * logo at 13px, 5px apart, the ones that do not have it faded. Shared by the
 * Instructions, Memory and Skills tables.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { AgentLogo } from "./agent-logo";
import { AGENTS } from "./model";

/** The short name a 150px cell has room for: "Claude", not "Claude Code". */
const SHORT: Record<AgentId, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "Copilot",
  gemini: "Gemini",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** "Codex", "Codex and Copilot", "Codex, Cursor and Copilot". */
function listed(ids: readonly AgentId[]): string {
  const names = ids.map((id) => SHORT[id]);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Who gets it, as a phrase for a sentence: "all 6 agents get them", "all but
 * Codex get them", "only Claude and OpenCode get them", "no agent gets them".
 * For a list whose rows all have the same readers, said once above the list.
 */
export function reachPhrase(
  readers: readonly AgentId[],
  agents: readonly AgentId[],
): string {
  const known = agents.filter((id) => readers.includes(id));
  const missing = agents.filter((id) => !readers.includes(id));
  if (known.length === 0) return "no agent gets them";
  if (missing.length === 0) {
    return agents.length === 1
      ? "only one agent gets them"
      : `all ${agents.length} agents get them`;
  }
  if (missing.length <= 2 && known.length > missing.length) {
    return `all but ${listed(missing)} get them`;
  }
  return `only ${listed(known)} get them`;
}

/**
 * Who gets it, in the fewest marks (2026-12-12 page pass: six logos on
 * every row were a strip of noise when everyone gets it). Everyone: "All 6
 * agents". Nearly everyone: the exceptions, "All but Codex". Otherwise the
 * readers' own logos, with their short names when one or two. Quiet 12px
 * meta; the full list is the hover and the screen reader's label.
 */
export function AgentReachShort({
  readers,
  agents,
  className,
}: {
  readers: readonly AgentId[];
  /** The agents on this Mac, in the app's order. */
  agents: readonly AgentId[];
  className?: string;
}): React.ReactElement {
  const known = agents.filter((id) => readers.includes(id));
  const missing = agents.filter((id) => !readers.includes(id));
  const everyone = known.length > 0 && missing.length === 0;
  const label =
    known.length === 0
      ? "No agent reads it"
      : everyone
        ? "Every agent reads it"
        : `Read by ${known.map((id) => AGENTS[id].name).join(", ")}`;
  const title =
    everyone || known.length === 0
      ? label
      : `${label}. Not by ${missing.map((id) => AGENTS[id].name).join(", ")}.`;
  const allBut =
    !everyone && missing.length <= 2 && known.length > missing.length;
  const [only] = agents;
  return (
    <span
      role="img"
      aria-label={label}
      title={title}
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1.5 text-2xs text-text-tertiary",
        className,
      )}
    >
      {known.length === 0 ? (
        <span className="truncate">No agent</span>
      ) : everyone ? (
        <span className="truncate">
          {agents.length === 1 && only
            ? AGENTS[only].name
            : `All ${agents.length} agents`}
        </span>
      ) : allBut ? (
        <span className="truncate">All but {listed(missing)}</span>
      ) : known.length <= 2 ? (
        <span className="truncate">{listed(known)}</span>
      ) : (
        <span className="inline-flex flex-none items-center gap-1">
          {known.map((id) => (
            <AgentLogo key={id} id={id} size={14} className="size-[13px]" />
          ))}
        </span>
      )}
    </span>
  );
}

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
