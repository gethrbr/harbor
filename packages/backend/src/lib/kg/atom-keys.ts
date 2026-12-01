/**
 * Canonical KG atom-id key format.
 *
 * Every KG surface - injection logs (`SpawnInjectionLog.atomIds`), `KGEvent.atomId`,
 * object-store manifests, and the context bundle - identifies a Convention atom as
 * `ka_conv_<conventionId>`, not the raw `Convention.id`. Any reverse-lookup that
 * joins a relational `Convention.id` (e.g. `AtomConflict.supersededAtomId`) back to
 * one of those surfaces must bridge through this helper - querying with the raw id
 * silently matches nothing (this is the propagation footgun documented here).
 *
 * The prefixes are also duplicated as file-local constants in
 * `spawn-injection-log.service.ts` and `context-overview.service.ts`; this module is
 * the shared source for new code.
 */

export const CONVENTION_ATOM_PREFIX = 'ka_conv_';
export const FACT_ATOM_PREFIX = 'ka_tmem_';
/**
 * A how-to is not a kg_atom, but its page is served, numbered
 * and cited like one, and served rows and citations hold plain strings. The
 * `ka_` prefix is what makes the rule editor refuse it as "not a rule"
 * (`agent.service.ts`, the generic `ka_` arm).
 */
const HOW_TO_ATOM_PREFIX = 'ka_howto_';

/**
 * Bridge a raw `Convention.id` to its canonical KG atom key. Idempotent - an id
 * that is already prefixed is returned unchanged, so an accidental double-bridge
 * can never mint the `ka_conv_ka_conv_…` key that would silently match nothing
 * (the exact footgun this module exists to prevent).
 */
export const conventionAtomKey = (conventionId: string): string =>
  conventionId.startsWith(CONVENTION_ATOM_PREFIX)
    ? conventionId
    : `${CONVENTION_ATOM_PREFIX}${conventionId}`;

/**
 * The same bridge for `Fact` rows. The stale queues join
 * `citation_observations.atomId` back to `Fact.id`, a join that silently
 * returns nothing if the raw id is used.
 */
export const factAtomKey = (factId: string): string =>
  factId.startsWith(FACT_ATOM_PREFIX) ? factId : `${FACT_ATOM_PREFIX}${factId}`;

/**
 * The REVERSE bridge: an atom key back to the relational row it mirrors.
 *
 * The retirement receipt carries `conventionId` / `factId` (each indexed,
 * and what `retirement-note.tsx` joins on to render *"this rule was retired"*),
 * while the corpus ledger sees only atom ids. Without this the chokepoint would
 * write receipts nothing could join to a rule.
 *
 * It lives HERE, beside the forward bridge, for the reason this module's
 * header already gives: a second answer to *"how do these two keyspaces relate"*
 * is the whole footgun. Returns `null` - never a bare slice - for an atom that
 * is not one of these kinds (`ka_run_…`, `ka_doc_…`, memory chunks), because
 * *"this atom has no relational row"* is a real answer and a truncated string is
 * not.
 */
export function relationalIdsFromAtomKey(atomId: string): {
  conventionId: string | null;
  factId: string | null;
} {
  const after = (prefix: string): string | null =>
    atomId.startsWith(prefix) && atomId.length > prefix.length
      ? atomId.slice(prefix.length)
      : null;

  return {
    conventionId: after(CONVENTION_ATOM_PREFIX),
    factId: after(FACT_ATOM_PREFIX),
  };
}

/** A how-to's served id, idempotent like the bridges above. */
export const howToAtomKey = (howToId: string): string =>
  howToId.startsWith(HOW_TO_ATOM_PREFIX)
    ? howToId
    : `${HOW_TO_ATOM_PREFIX}${howToId}`;
