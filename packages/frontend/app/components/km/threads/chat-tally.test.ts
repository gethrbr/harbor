import { describe, expect, it } from "vitest";

import { chatTally } from "./chat-tally";
import type { ThreadBlock, ThreadDelivery, ThreadLearning } from "./model";

const delivery = (over: Partial<ThreadDelivery> = {}): ThreadDelivery => ({
  start: 0,
  updates: 0,
  afterCompact: 0,
  nothingNew: 0,
  ...over,
});

const learning = (status: ThreadLearning["status"]): ThreadLearning => ({
  id: `l-${status}`,
  shortId: null,
  text: "Use pnpm, never npm.",
  kind: "CONVENTION",
  status,
  createdAt: "2026-12-11T09:00:00.000Z",
  sessionId: "s1",
  said: null,
  recommendationId: null,
  rule: null,
  messageIndex: null,
});

const block: ThreadBlock = {
  at: "2026-12-11T09:01:00.000Z",
  outcome: "denied",
  mode: "block",
  via: "command",
  subject: "rm -rf src",
  ruleId: "rm-recursive",
  rule: "Never delete source folders.",
  code: null,
  messageIndex: null,
};

describe("chatTally", () => {
  it("says nothing when Harbor did nothing it can count", () => {
    expect(chatTally(delivery({ nothingNew: 4 }), null, [])).toBeNull();
    expect(chatTally(delivery(), undefined, undefined)).toBeNull();
  });

  it("counts sends, not rules, across start, updates and compaction", () => {
    expect(chatTally(delivery({ start: 1 }), null, [])).toBe("Rules sent once");
    expect(
      chatTally(delivery({ start: 1, updates: 1, afterCompact: 1 }), null, []),
    ).toBe("Rules sent 3 times");
  });

  it("adds stops and learnings kept, leaving out undone ones", () => {
    expect(
      chatTally(
        delivery({ start: 1, updates: 2 }),
        [learning("live"), learning("staged"), learning("dismissed")],
        [block],
      ),
    ).toBe("Rules sent 3 times · 1 stop · 2 learned");
    expect(chatTally(delivery(), null, [block, block])).toBe("2 stops");
  });
});
