// The Space's inherited line: "filed here" is not "reaches here". The
// list is a plain equality on the row's own rung, so the workspace-wide rows
// that also reach this Space's agents are genuinely absent from it - and a
// governance screen that silently omits two thirds of what an agent reads is
// worse than no screen. Hence this, and nothing else.

import { Link } from "react-router";

import type { SpaceHome } from "@/lib/api/context-spaces";
import { LIBRARY_PATH } from "@/lib/constants/routes";

export function InheritedNotice({
  data,
  rungLabel,
}: {
  data: SpaceHome;
  /** The rung's noun from `useScopeVocabulary`: "Space". */
  rungLabel: string;
}) {
  const inherited = data.rules.inherited + data.memories.inherited;

  if (inherited === 0) return null;

  return (
    <p className="px-1 text-xs text-text-tertiary">
      This list shows what is <span className="font-medium">filed here</span>. A
      further <span className="tabular-nums">{inherited}</span> workspace-wide{" "}
      {inherited === 1 ? "entry" : "entries"} also{" "}
      {inherited === 1 ? "reaches" : "reach"} agents in this{" "}
      {rungLabel.toLowerCase()} ·{" "}
      <Link to={LIBRARY_PATH} className="underline-offset-2 hover:underline">
        See everything
      </Link>
    </p>
  );
}
