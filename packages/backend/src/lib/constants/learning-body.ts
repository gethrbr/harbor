/**
 * The one ceiling on how long a learning body may be.
 *
 * `Convention.body` and `Recommendation.body` are `Text` columns, so a
 * convention captured from the CLI or a connector lands intact instead of cut
 * mid-sentence. Ingestion, approve, and manual convention create/update all
 * gate on this one ceiling, so a body that can be stored can also be approved.
 *
 * Anything that gates a learning body reads this constant. Deliberately not
 * covered: an always-on rule's body (`always-on.validation.ts`), which is
 * injected into every prompt and stays short for prompt budget, not storage.
 */
export const MAX_LEARNING_BODY_CHARS = 8_000;

/**
 * Floor for the same field. Below this a "convention" is a fragment, not a rule
 * anyone can act on - it is a quality gate, not a storage one.
 */
export const MIN_LEARNING_BODY_CHARS = 5;
