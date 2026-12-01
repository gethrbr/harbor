import { describe, expect, it } from "vitest";

import { agentPrOrigin } from "./agent-pr-origin";

const review = {
  agent: "claude",
  signal: "branch",
  prNumber: 123,
  headRef: "claude/fix-retry-x1",
  fromReview: true,
};

describe("agentPrOrigin - the /review token for an agent PR row", () => {
  it("names a review row as the review of an agent PR, with its branch", () => {
    expect(agentPrOrigin(review, null)).toBe(
      "from your review of agent PR #123 (claude/fix-retry-x1)",
    );
  });

  it("keeps the reviewer's name when the pipeline recorded one", () => {
    expect(agentPrOrigin(review, "Dana")).toBe(
      "by Dana, from your review of agent PR #123 (claude/fix-retry-x1)",
    );
  });

  it("says the agent PR's own description is not a review", () => {
    expect(agentPrOrigin({ ...review, fromReview: false }, null)).toBe(
      "captured from agent PR #123 (claude/fix-retry-x1)",
    );
    expect(agentPrOrigin({ ...review, fromReview: false }, "Maya")).toBe(
      "by Maya on agent PR #123 (claude/fix-retry-x1)",
    );
  });

  it("drops the branch it was not told, rather than printing empty brackets", () => {
    const { headRef: _headRef, ...noBranch } = review;
    void _headRef;
    expect(agentPrOrigin(noBranch, null)).toBe(
      "from your review of agent PR #123",
    );
  });

  it("says nothing for a row that did not come from an agent PR", () => {
    expect(agentPrOrigin(undefined, "Dana")).toBeNull();
    expect(agentPrOrigin(null, null)).toBeNull();
  });
});
