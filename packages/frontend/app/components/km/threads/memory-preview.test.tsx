import { describe, expect, it } from "vitest";

import { learningPath } from "./memory-preview";

describe("learningPath", () => {
  it("opens the rule on Learnings", () => {
    expect(learningPath("a b")).toBe("/knowledge?type=learnings&item=a%20b");
  });
});
