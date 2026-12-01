/**
 * The serving signal, three-valued.
 *
 * The pruning lane's claim is "nobody serves this rule". That is a statistic
 * about the corpus, and proposing a retirement is not a licence to assert
 * something that was not observed.
 *
 * The legacy `injectionCount` counter is ticked only by a client callback and
 * by skills, so a zero there does not mean "not served". And
 * `citation_observations` begins the day the nightly join job first ran, so
 * for atoms older than that, "no serving record" means not measured, not "not
 * served". Unmeasured is not zero.
 *
 * Like subject-death, which refuses to retire when it cannot separate "the
 * file is gone" from "the file is in the sibling repo", this cannot separate
 * "nobody used it" from "nobody was watching". So the type carries a third
 * value rather than a boolean that has to lie in one direction.
 */

/**
 * `served` - a serving record exists (a counter tick or an observation).
 * `never_served` - no record, and the atom has lived entirely inside the
 *                  instrument's window, so its absence is an observation.
 * `not_measured` - the atom predates the instrument (or the instrument has never
 *                  recorded anything here). Neither claim is available.
 */
export type ServingState = 'served' | 'never_served' | 'not_measured';

interface ServingSignalInput {
  /** When the atom entered the corpus - compared against the window's start. */
  createdAt: Date;
  /**
   * The legacy counter. A tick is still positive evidence of serving, but a
   * zero is never trusted: nothing ticks it for most atoms.
   */
  injectionCount: number;
  /** Any `citation_observation` row for this atom - served, cited or not. */
  hasObservation: boolean;
}

export interface InstrumentWindow {
  /**
   * Earliest `citation_observations.occurredAt` for the workspace, or `null`
   * when the instrument has never recorded anything there.
   *
   * Per workspace, deliberately. One workspace's instrument coverage is
   * no evidence about another's, and a global window would let a busy workspace
   * license pruning proposals in a silent one.
   */
  since: Date | null;
}

export function resolveServingState(
  input: ServingSignalInput,
  window: InstrumentWindow
): ServingState {
  if (input.injectionCount > 0 || input.hasObservation) return 'served';
  // No witness ever ran here, so nothing about this atom is knowable from usage.
  if (window.since === null) return 'not_measured';
  // Born before the witness, so its silence covers a period we cannot see.
  if (input.createdAt < window.since) return 'not_measured';
  return 'never_served';
}

/**
 * The evidence sentence a lane is allowed to print for each state. Kept beside
 * the resolver so a future caller cannot pair `not_measured` with a claim of
 * non-use: the exact substitution "unmeasured is not zero" forbids.
 */
export function describeServingState(
  state: ServingState,
  lastCitedAt: Date | null
): string {
  if (state === 'served') {
    return lastCitedAt
      ? `agents cited this on ${lastCitedAt.toISOString().slice(0, 10)}`
      : 'served to agents, not cited';
  }
  if (state === 'never_served') return 'never served since it was created';
  return 'usage not measured for this rule';
}

/**
 * The pruning lane's evidence, once that lane asks "not served in N days"
 * instead of "never served, ever".
 *
 * **Two sentences, because NULL and a date are two different facts and the
 * old lane could only say one of them.** A rule with a date stopped being used;
 * a rule with `null` was never recorded as used at all, and the only reason
 * that may be read as "unused" rather than "unmeasured" is that the serve
 * ledger's window already vouched for the period - which `classifyRule`
 * checked before this row got here. Saying "never sent" without that check is
 * precisely the claim an audit caught being made over a six-week-old archive.
 */
export function describeLastServed(
  lastServedAt: Date | null,
  windowDays: number
): string {
  return lastServedAt
    ? `last sent to an agent on ${lastServedAt.toISOString().slice(0, 10)}`
    : `no agent has received it in ${windowDays} days`;
}

/**
 * Rank key for the verification lane (*"rank
 * by cited-recently, so the rules asking for a human's attention are the ones
 * agents are actually still using"*).
 *
 * Descending. Never-cited and unmeasured rows sort last rather than being
 * dropped: an unconfirmed rule is a verification task whether or not we can see
 * it being used: the *"a heavily-injected fact that's gone stale"* case runs
 * in the other direction and both belong in the queue.
 */
export function citedRecencyRank(lastCitedAt: Date | null): number {
  return lastCitedAt ? lastCitedAt.getTime() : -1;
}
