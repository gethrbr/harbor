/**
 * The staged-chunk session id a connector distill writes. It is the one thing
 * that tells a connector chunk from an agent's: the gate raises a PENDING
 * Recommendation for it without stamping `suggestedAt` (its idempotency is
 * keyed on `Recommendation.sourceId`), so any reader that treats
 * `suggestedAt: null` as "nobody has decided yet" must exclude this prefix, or
 * it will decide on the reviewer's behalf. `listUnresolved` is that reader.
 */
export const CONNECTOR_SESSION_PREFIX = 'connector:';

export function connectorSessionId(
  source: string,
  dedupSuffix: string
): string {
  return `${CONNECTOR_SESSION_PREFIX}${source}:${dedupSuffix}`;
}

/**
 * A chunk distilled from a pull request's REVIEW conversation
 * (`reviewConversationKey`, `{repo}:pr:{n}:review`): the inline comments on a
 * person's PR, or the whole review of a coding agent's. Every row either one
 * yields is held for a person in every capture mode (the connector gate's
 * `pr_review` and `agent_pr_review`).
 *
 * Read off the session id because that is all a staged chunk keeps of where it
 * came from: the connector, then the dedup suffix, which is the conversation
 * key with every non-alphanumeric character turned to `_`, then `_` and an
 * 8-hex body hash (`dedupSuffix` in the distill engine).
 */
const PR_REVIEW_SESSION = new RegExp(
  `^${CONNECTOR_SESSION_PREFIX}github:.+_pr_\\d+_review_[0-9a-f]{8}$`
);

export function sessionIsPrReview(sessionId: string): boolean {
  return PR_REVIEW_SESSION.test(sessionId);
}
