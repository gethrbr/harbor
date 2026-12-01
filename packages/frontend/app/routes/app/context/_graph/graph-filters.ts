/**
 * The Graph's kind lens.
 *
 * `types: null` means "no filter" - every atom passes. Restricting `All`
 * to a user-facing allowlist (convention / fact) drops the task,
 * user-activity, run-outcome and memory-chunk atoms the canvas already draws,
 * which silently empties most space graphs.
 *
 * There is no `Sources` filter: nothing mints `ka_doc_` atoms, so it could
 * never return a row. The renderer still draws `doc` (see `NODE_STYLES` in
 * `kg-graph-view.tsx`); this list is only what a person can ask for.
 */
import type { KgAtom, KgAtomType } from "@/lib/api/kg";
import { FACTS_MENU_LABEL } from "@/lib/edition-copy";
import { STORED_FACT_ATOM_TYPE } from "@/lib/stored-values";

export type KindKey = "ALL" | "RULES" | "MEMORY";

export const KIND_FILTERS: readonly {
  key: KindKey;
  label: string;
  types: KgAtomType[] | null;
}[] = [
  { key: "ALL", label: "All", types: null },
  { key: "RULES", label: "Rules", types: ["convention"] },
  { key: "MEMORY", label: FACTS_MENU_LABEL, types: [STORED_FACT_ATOM_TYPE] },
];

export function filterAtomsByKind(atoms: KgAtom[], kind: KindKey): KgAtom[] {
  const def = KIND_FILTERS.find((k) => k.key === kind) ?? KIND_FILTERS[0];
  if (def.types === null) return atoms;
  const allowed = new Set<KgAtomType>(def.types);
  // `task` is the fallback for an atom with no type - the same default the
  // canvas paints with, so the filter and the dot can never disagree.
  return atoms.filter((atom) =>
    allowed.has((atom.type ?? "task") as KgAtomType),
  );
}

/** The label for a kind key - used by the "this filter emptied the view" state. */
export function kindLabel(kind: KindKey): string {
  return KIND_FILTERS.find((k) => k.key === kind)?.label ?? "All";
}

/**
 * `?kind=` → a kind this list offers, or `ALL` for anything else (a hand-typed
 * value, or a kind retired since the link was made).
 */
export function parseKindKey(raw: string | null | undefined): KindKey {
  return KIND_FILTERS.find((kind) => kind.key === raw)?.key ?? "ALL";
}
