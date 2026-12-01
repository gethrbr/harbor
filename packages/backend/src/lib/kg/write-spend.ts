/**
 * The arithmetic for write spend, and its units.
 *
 * `TokenUsage.cost` is stored in cents, not dollars (see `token-tracking.ts`).
 * Treating it as dollars would publish the cost at 100 times its price.
 *
 * So the unit lives in the names: everything read out of the database is
 * `...Cents`, everything rendered is `...Usd`, and {@link centsToUsd} is the
 * only place the two meet. A field called `writeSpendCents` cannot be summed
 * into a dollar total by accident.
 */

/**
 * The `TokenUsage.operation` labels that make up the knowledge graph write
 * path.
 *
 * A read that costs money is not in here. `context_ask` (asking the brain from
 * the web) and `agent_completion` (the chat agent) are inference, and mixing
 * them in would make the number move with traffic instead of with the corpus.
 *
 * `intelligence` is the label `knowledge-source.service.ts` puts on atom
 * extraction from a source. Older rows also used it for dashboard reads; the
 * two cannot be separated, so all are counted as writes.
 */
export const WRITE_PATH_OPERATIONS: readonly string[] = [
  'connector_distill',
  'intelligence',
  'contradiction',
  // The conflict card's merge draft: a model drafts, and what the human
  // confirms becomes a new atom, so this call buys corpus.
  'conflict_merge',
];

/** Cents to dollars. The only conversion in the codebase; see the header. */
export function centsToUsd(cents: number): number {
  return cents / 100;
}

/**
 * Write spend per cited atom in USD, or `null` for "not measured".
 *
 * `null` is one of the two answers, not a failure. With zero citations there
 * is no denominator, and printing `$0.00` for a workspace that spent money
 * and got no citations back would say the opposite of what happened.
 *
 * `citedAtomsDistinct` must be distinct atoms, not citation occurrences.
 * Occurrences move with traffic, so citing the same atom twice as often would
 * halve the price of a brain that bought nothing new.
 */
export function costPerCitedAtomUsd(
  writeSpendCents: number,
  citedAtomsDistinct: number
): number | null {
  if (citedAtomsDistinct <= 0) return null;
  return centsToUsd(writeSpendCents) / citedAtomsDistinct;
}

/**
 * Is this spend row priced?
 *
 * `cost = 0` on a row with real tokens is unpriced, not free: such rows come
 * from rounding a small call to the nearest cent, which floors it to 0. A
 * workspace whose spend rows are all unpriced must read "unpriced", not "the
 * brain was free".
 *
 * A row with zero tokens and zero cost is correctly priced: nothing was
 * bought, so nothing is owed. Only tokens without a price is unpriced.
 */
export function isUnpricedSpendRow(row: {
  cost: number | null;
  totalTokens: number;
}): boolean {
  return (row.cost === null || row.cost === 0) && row.totalTokens > 0;
}
