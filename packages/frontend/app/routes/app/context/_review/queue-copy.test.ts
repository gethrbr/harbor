import { describe, expect, it } from "vitest";

import {
  instrumentSentence,
  isJudgeableAsUnused,
  laneOverlap,
  ownerLabel,
  partitionPruning,
  verbsForLane,
} from "./queue-copy";
import type { ContextQueueRow } from "../../../../lib/api/context-queues";

function row(over: Partial<ContextQueueRow> = {}): ContextQueueRow {
  return {
    id: "c1",
    kind: "CONVENTION",
    title: "Always use named exports",
    scopeLevel: "workspace",
    spaceId: null,
    ageDays: 120,
    lastReviewedAt: null,
    servingState: "never_served",
    lastCitedAt: null,
    evidence: "never served since it was created",
    ownerId: "u1",
    ownerName: "Dana",
    ...over,
  };
}

describe("the pruning lane's premise", () => {
  it("refuses to call anything unused when nothing has been recorded", () => {
    expect(isJudgeableAsUnused(null)).toBe(false);
  });

  it("accepts a window the server has stated", () => {
    expect(isJudgeableAsUnused("2026-08-01T00:00:00.000Z")).toBe(true);
  });

  it("a row the citation instrument never saw is still prunable", () => {
    const { prunable, unmeasured } = partitionPruning(
      [row({ id: "a", servingState: "not_measured", ageDays: 999 })],
      "2026-08-01T00:00:00.000Z",
    );
    expect(prunable.map((r) => r.id)).toEqual(["a"]);
    expect(unmeasured).toEqual([]);
  });

  it("partitions every row OUT of prunable when there is no window", () => {
    const { prunable, unmeasured } = partitionPruning(
      [
        row({ id: "a", servingState: "never_served" }),
        row({ id: "b", servingState: "not_measured" }),
      ],
      null,
    );
    expect(prunable).toEqual([]);
    expect(unmeasured.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("KEEPS the rows rather than filtering them away", () => {
    const rows = [row({ id: "a" }), row({ id: "b" }), row({ id: "c" })];
    for (const since of [null, "2026-08-01T00:00:00.000Z"]) {
      const { prunable, unmeasured } = partitionPruning(rows, since);
      expect(prunable.length + unmeasured.length).toBe(rows.length);
    }
  });
});

describe("laneOverlap: the property a merged render would destroy", () => {
  it("is empty when the server's predicates are disjoint", () => {
    expect(laneOverlap([row({ id: "a" })], [row({ id: "b" })])).toEqual([]);
  });

  it("names the offender when they are not", () => {
    expect(laneOverlap([row({ id: "a" })], [row({ id: "a" })])).toEqual(["a"]);
  });
});

describe("ownerLabel: unowned is a state, not a blank", () => {
  it("gives the absence a word", () => {
    expect(ownerLabel(row({ ownerId: null, ownerName: null }))).toBe("Unowned");
  });

  it("uses the name when there is one", () => {
    expect(ownerLabel(row())).toBe("Dana");
  });
});

describe("instrumentSentence: the window ships with the verdict", () => {
  it("says nothing has ever been recorded when the window is null", () => {
    const sentence = instrumentSentence(null);
    expect(sentence).toMatch(/Nothing has recorded/);
    expect(sentence).not.toMatch(/since \d{4}/);
  });

  it("names the day the instrument opened", () => {
    expect(instrumentSentence("2026-08-01T00:00:00.000Z")).toMatch(
      /since 2026-08-01/,
    );
  });
});

describe("verbsForLane: only verbs that do something", () => {
  it("offers retire AND keep where nobody uses the rule", () => {
    expect(verbsForLane("pruning")).toEqual(["retire", "keep"]);
  });

  it("offers confirm, and only confirm, where the rule is in use", () => {
    expect(verbsForLane("verification")).toEqual(["confirm"]);
  });

  it("offers nothing where the rule cannot be judged", () => {
    expect(verbsForLane("unmeasured")).toEqual([]);
  });

  it("never offers the same verb in both lanes", () => {
    const pruning = new Set(verbsForLane("pruning"));
    const shared = verbsForLane("verification").filter((v) => pruning.has(v));
    expect(shared).toEqual([]);
  });
});
