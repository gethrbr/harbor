/**
 * When a fact became true at its source, as opposed to when Harbor read it.
 *
 * A connector imports a long history at switch-on, so an old decision and its
 * later reversal are read on the same afternoon and carry the same
 * `capturedAt`. Two contradictions from one import would then be decided by
 * processing order, and a citation would print the import date under an old
 * rule. So the distiller stamps `validAt` from the quoted message's own time,
 * and everything that asks "how old is this fact" reads it through here.
 *
 * Atoms distilled without `validAt` have no source date stored anywhere (the
 * event payload is purged after 7 days), so they answer with their read time.
 */
import type { AtomProvenance } from '@/lib/types/knowledge-graph';

/**
 * A parseable ISO string as a Date, or null.
 *
 * `provenance` is projected from untyped Json, so a field typed `string` can
 * hold anything. A number would coerce to a valid but bogus 1970 date and
 * quietly win or lose every recency contest; only a string that parses counts.
 */
export function parseIsoTime(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * The fact's source date: `validAt`, else the read time `capturedAt`, else
 * null. A bad `validAt` falls through to `capturedAt` rather than to null,
 * because the read time is still a true upper bound on when the fact was said.
 */
export function provenanceValidTime(
  provenance: Pick<AtomProvenance, 'validAt' | 'capturedAt'> | null | undefined
): Date | null {
  if (!provenance) return null;
  return (
    parseIsoTime(provenance.validAt) ?? parseIsoTime(provenance.capturedAt)
  );
}
