/**
 * A `citationObservation.groupBy` stand-in for the atom-suppression load
 * (`loadAtomSuppression`): it counts the given rows per (atomId, cited) the way
 * Postgres would, honouring the `alwaysOn` filter in `where`.
 */
export interface ObservationRow {
  atomId: string;
  cited: boolean;
  alwaysOn: boolean;
}

export interface ObservationGroup {
  atomId: string;
  cited: boolean;
  _count: { _all: number };
}

export function groupObservations(
  rows: readonly ObservationRow[],
  where: { alwaysOn?: boolean } = {}
): ObservationGroup[] {
  const counts = new Map<string, ObservationGroup>();
  for (const r of rows) {
    if (where.alwaysOn !== undefined && r.alwaysOn !== where.alwaysOn) continue;
    const key = `${r.atomId}\u0000${String(r.cited)}`;
    const g = counts.get(key) ?? {
      atomId: r.atomId,
      cited: r.cited,
      _count: { _all: 0 },
    };
    g._count._all += 1;
    counts.set(key, g);
  }
  return [...counts.values()];
}
