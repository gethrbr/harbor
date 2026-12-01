/**
 * The receipts subject-death wrote.
 *
 * The receipt rule: *"an automatic act with no receipt is indistinguishable from data
 * loss."* The way back exists (`Activate` on an archived row re-mints
 * the atom), so this is the sentence that goes next to it.
 */
import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

/** A retirement's two outcomes. `proposed` is not the lesser one: see `reposInScope`. */
export type RetirementOutcome = "retired" | "proposed";

/**
 * Why a contradiction was only proposed. Three values rather than one boolean,
 * because "we did not retire this" for three different reasons is three
 * different things to tell a person - and each names what would make it decidable.
 */
export type UndecidableReason =
  | "multi-repo-scope"
  | "origin-not-bound"
  | "unrecognized-scope";

export interface AtomRetirement {
  atomId: string;
  conventionId: string | null;
  factId: string | null;
  outcome: RetirementOutcome;
  cause: string;
  undecidableReason: UndecidableReason | null;
  /** The fact, copied at decision time so a later push cannot rewrite it. */
  evidence: string;
  signalKind: string;
  /** The commit sha, so a reader can walk back to the push itself. */
  signalRef: string | null;
  reposInScope: number;
  /**
   * `null` means not measured, and it must never render as `0`. The
   * auto-retire contract is explicit about this, and it is not hypothetical: citation rows
   * exist in one workspace and in none of the others, so *"0 citations"* would
   * usually mean *"nobody ever looked"* while reading as *"nobody ever used it"*.
   */
  citationCount: number | null;
  decidedAt: string;
}

export function useRetirements() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["retirements", workspaceId],
    queryFn: async (): Promise<AtomRetirement[]> => {
      const { data } = await api.get(
        `/workspaces/${workspaceId}/context/retirements`,
      );
      return data.data as AtomRetirement[];
    },
    enabled: Boolean(workspaceId),
  });
}

/**
 * Index the receipts by the row they belong to, so a list render is a lookup
 * rather than a scan per row.
 *
 * Keyed by the ENTITY id, not the atom id: the list renders rows, and making
 * every caller reconstruct `ka_conv_<id>` would put the atom-id convention in
 * one more place that can drift from the writer.
 */
export function indexRetirementsByRow(
  rows: readonly AtomRetirement[] | undefined,
): Map<string, AtomRetirement> {
  const index = new Map<string, AtomRetirement>();
  for (const row of rows ?? []) {
    const key = row.conventionId ?? row.factId;
    if (key) index.set(key, row);
  }
  return index;
}
