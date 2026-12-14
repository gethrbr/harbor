import { describe, expect, it } from "vitest";

import { configuredEffort, shownEffort } from "./composer-options";

// Roei's own Claude Code settings on 2026-12-14: xhigh overall, medium on the newest Opus.
const claude = {
  defaultModel: "opus",
  effort: {
    level: "xhigh" as const,
    byModel: {
      "claude-opus-5": "xhigh" as const,
      "claude-opus-5-5": "medium" as const,
      "claude-fable-5-1": "xhigh" as const,
    },
  },
};

describe("configuredEffort", () => {
  it("reads a model's own entry by its id", () => {
    expect(configuredEffort("claude-opus-5", claude)).toBe("xhigh");
  });

  it("reads an alias as the newest id it names", () => {
    expect(configuredEffort("opus", claude)).toBe("medium");
    expect(configuredEffort("fable", claude)).toBe("xhigh");
  });

  it("reads the default model when none is picked", () => {
    expect(configuredEffort(null, claude)).toBe("medium");
  });

  it("falls back to the agent's level for a model with no entry", () => {
    expect(configuredEffort("sonnet", claude)).toBe("xhigh");
  });
});

describe("shownEffort", () => {
  it("shows the level picked", () => {
    expect(shownEffort("low", "claude", "opus", claude)).toBe("low");
  });

  it("shows the agent's own setting when nothing is picked, never a bare Default", () => {
    expect(shownEffort(null, "claude", null, claude)).toBe("medium");
  });

  it("names the level Harbor sends when the agent's config sets none", () => {
    expect(shownEffort(null, "claude", null, undefined)).toBe("high");
    expect(shownEffort(null, "codex", null, undefined)).toBe("medium");
    expect(
      shownEffort(null, "copilot", null, {
        defaultModel: null,
        effort: { level: "max", byModel: {} },
      }),
    ).toBe("medium");
  });

  it("is none for an agent whose CLI takes no level", () => {
    expect(shownEffort("high", "cursor", null, undefined)).toBe(null);
  });
});
