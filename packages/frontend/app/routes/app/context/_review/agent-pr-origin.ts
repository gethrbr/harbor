/**
 * the provenance token for a /review row that came
 * from a coding agent's pull request.
 *
 * The row already says WHERE it came from ("by dana on GitHub"). For an agent
 * PR that is not enough to decide on: a reviewer correcting an agent is the
 * most valuable row in the queue, and it is held here in every capture mode,
 * so the person deciding needs to see at a glance that it is one, and which PR
 * and branch it came from. The PR link itself is the row's source link.
 */
import type { AgentPrProvenance } from "@/lib/api/recommendations";

/**
 * The origin phrase: "from your review of agent PR n (branch)" for a review
 * row, "captured from agent PR n (branch)" for the PR's own description, each
 * led by the author when one was recorded. Returns `null` when the row did not
 * come from an agent PR, so the caller keeps its own wording.
 */
export function agentPrOrigin(
  mark: AgentPrProvenance | null | undefined,
  author: string | null,
): string | null {
  if (!mark || typeof mark.prNumber !== "number") return null;
  const branch = mark.headRef ? ` (${mark.headRef})` : "";
  const pr = `agent PR #${mark.prNumber}${branch}`;
  if (mark.fromReview) {
    return author
      ? `by ${author}, from your review of ${pr}`
      : `from your review of ${pr}`;
  }
  return author ? `by ${author} on ${pr}` : `captured from ${pr}`;
}
