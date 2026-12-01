/**
 * Put `removed` rows back into `current`, each beside the row it sat after in
 * `before`, and nothing else.
 *
 * Re-inserting only this gesture's own rows leaves every other mutation's
 * changes alone, unlike writing the whole `before` snapshot back. A row already
 * present again (a refetch brought it) is not duplicated.
 */
export function restoreRemovedRows<T extends { readonly id: string }>(
  current: readonly T[],
  before: readonly T[],
  removed: ReadonlySet<string>,
): T[] {
  const out = [...current];
  const present = new Set(current.map((row) => row.id));
  before.forEach((row, index) => {
    if (!removed.has(row.id) || present.has(row.id)) return;
    let at = 0;
    for (let prev = index - 1; prev >= 0; prev -= 1) {
      const neighbour = out.findIndex((r) => r.id === before[prev].id);
      if (neighbour >= 0) {
        at = neighbour + 1;
        break;
      }
    }
    out.splice(at, 0, row);
    present.add(row.id);
  });
  return out;
}
