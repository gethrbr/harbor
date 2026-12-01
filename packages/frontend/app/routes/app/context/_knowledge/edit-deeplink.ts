import type { KnowledgeRow } from "./knowledge-rows";

/**
 * `?edit=<entityId>` - the deep link every citation chip, graph node and
 * cite-rate row produces, resolved as a pure rule.
 *
 * It is three states, not two. On a cold navigation the library mounts with an
 * empty cache, so "rows have not arrived" (`waiting`) must not be read as "the
 * id is gone" (`missing`), or the param is stripped before its data lands.
 */
export type EditDeepLinkResolution =
  | { state: "idle" }
  /** Rows have not arrived. Hold the param; decide nothing. */
  | { state: "waiting" }
  | { state: "found"; row: KnowledgeRow }
  /**
   * Loaded, and the id is not among the rows: a citation naming an atom whose
   * library row is gone. The caller says so rather than clearing the param
   * silently, which reads as a product that ignored the click.
   */
  | { state: "missing" };

export function resolveEditDeepLink(args: {
  editId: string | null;
  isLoading: boolean;
  rows: readonly KnowledgeRow[];
}): EditDeepLinkResolution {
  const { editId, isLoading, rows } = args;
  if (!editId) return { state: "idle" };
  if (isLoading) return { state: "waiting" };
  const row = rows.find((candidate) => candidate.id === editId);
  return row ? { state: "found", row } : { state: "missing" };
}

/**
 * The history state a drawer-opening push carries.
 *
 * `?edit=` stays in the URL while the drawer is open, and the close has two
 * right answers: after our own push, step Back to the entry the push left;
 * after arriving on a link, replace the param away so Back still reaches the
 * page the link was on. This marker tells the two apart, and it survives a
 * reload because the browser keeps an entry's state.
 */
export const EDIT_PUSHED_STATE = { knowledgeDrawer: true } as const;

export function isEditPushed(state: unknown): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    "knowledgeDrawer" in state &&
    state.knowledgeDrawer === true
  );
}
