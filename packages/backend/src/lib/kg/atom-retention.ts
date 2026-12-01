/**
 * How long ago an atom was last in use, and whether that is past a recall
 * window. The window itself is the edition's (`services/usage-limits.ts`,
 * `recallRetentionDays`); the local edition's is unbounded, so nothing ages out.
 *
 * Past-window atoms are archived from recall, never deleted, and come back
 * when the window widens or the atom is used again.
 */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Minimal recency-bearing shape shared by every atom (both manifests). */
interface AtomRecency {
  created: string;
  /** Bumped on every successful injection touch (a manifest write). */
  lastAccessedAt?: string;
  /** Bumped on genuine reinforcement (run/chat completion with tag overlap). */
  lastReinforcedAt?: string;
}

/**
 * The atom's "still in active use" recency (ms epoch) - the latest of creation,
 * last injection touch, and last reinforcement. Rolls forward as the atom is
 * recalled/reinforced, so an actively-used atom never ages out of its window.
 * Returns `null` when no timestamp parses (caller treats as fail-open).
 */
export function atomRecencyMs(atom: AtomRecency): number | null {
  let max: number | null = null;
  for (const iso of [
    atom.created,
    atom.lastAccessedAt,
    atom.lastReinforcedAt,
  ]) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) continue;
    if (max === null || ms > max) max = ms;
  }
  return max;
}

/**
 * Is this atom past the retention window? Past-window atoms are archived
 * from recall (never deleted). Fail-open: an unbounded window or an
 * unparseable recency is never past-window - we never
 * hide knowledge on uncertainty. Uses a strict `>` so an atom exactly at the
 * window boundary is still in-window.
 */
export function isAtomPastRetention(
  atom: AtomRecency,
  windowDays: number,
  now: number
): boolean {
  if (!Number.isFinite(windowDays)) return false;
  const recency = atomRecencyMs(atom);
  if (recency === null) return false;
  return now - recency > windowDays * MS_PER_DAY;
}
