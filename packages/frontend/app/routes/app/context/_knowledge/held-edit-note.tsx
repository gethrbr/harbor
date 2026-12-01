// An agent's edit that adds a link, an install, a risky
// command or a secret waits for a person, and agents keep the previous version
// until then. The how-to's own page is where it is answered; this line is how
// somebody reading the list finds out that one is waiting.

import type { HowToSummary } from "@/lib/api/how-tos";

import type { KnowledgeRow } from "./knowledge-rows";

/**
 * `An edit waits for you.`, on a how-to row with a held edit.
 */
export function HeldEditNote({ row }: { row: KnowledgeRow }) {
  if (row.entity.type !== "howTo") return null;
  if (row.entity.data.heldCount === 0) return null;
  return <HeldEditLine howTo={row.entity.data} />;
}

function HeldEditLine({ howTo }: { howTo: HowToSummary }) {
  return (
    <p className="mt-1 text-xs text-text-tertiary">
      {howTo.heldCount === 1
        ? "An edit waits for you."
        : `${howTo.heldCount} edits wait for you.`}
    </p>
  );
}
