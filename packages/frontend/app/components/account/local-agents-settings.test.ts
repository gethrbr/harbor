import { describe, expect, it } from "vitest";

import { agentWords, lastSessionOf } from "./local-agents-settings";

describe("lastSessionOf", () => {
  it("takes each agent's own newest session across repos", () => {
    const sessions = {
      count: 3,
      days: 30,
      byAgent: { claude: 2, codex: 1 },
      lastAt: {
        a: {
          claude: "2026-12-01T10:00:00.000Z",
          codex: "2026-12-05T09:00:00.000Z",
        },
        b: { claude: "2026-12-06T08:00:00.000Z" },
      },
    };
    expect(lastSessionOf(sessions, "claude")).toBe("2026-12-06T08:00:00.000Z");
    expect(lastSessionOf(sessions, "codex")).toBe("2026-12-05T09:00:00.000Z");
  });

  it("is null when the scan has no session for the agent, or no times at all", () => {
    expect(
      lastSessionOf({ count: 0, days: 30, byAgent: {} }, "cursor"),
    ).toBeNull();
    expect(lastSessionOf(undefined, "copilot")).toBeNull();
  });
});

describe("agentWords", () => {
  it("takes doctor's word over the token list, which said Set up for agents doctor found half set up", () => {
    expect(agentWords("Needs harbor init", true)).toBe("Needs harbor init");
  });

  it("falls back to the token list only where doctor cannot run", () => {
    expect(agentWords(null, true)).toBe("Set up");
    expect(agentWords(null, false)).toBe("Not set up with Harbor");
  });
});
