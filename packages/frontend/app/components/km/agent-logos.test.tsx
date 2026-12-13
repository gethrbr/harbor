import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { AgentId } from "@/lib/api/knowledge-contract";

import { AgentReachShort } from "./agent-logos";

const SIX: AgentId[] = [
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
];

function cell(readers: AgentId[]): HTMLElement {
  render(<AgentReachShort readers={readers} agents={SIX} />);
  return screen.getByRole("img");
}

describe("AgentReachShort", () => {
  it("says All 6 agents when everyone gets it, with no logos", () => {
    const who = cell(SIX);
    expect(who).toHaveTextContent("All 6 agents");
    expect(who).toHaveAccessibleName("Every agent reads it");
    expect(who.querySelectorAll("svg, img")).toHaveLength(0);
  });

  it("names the exceptions when nearly everyone gets it", () => {
    const who = cell(["claude", "cursor", "copilot", "gemini", "opencode"]);
    expect(who).toHaveTextContent("All but Codex");
    expect(who).toHaveAttribute(
      "title",
      "Read by Claude Code, Cursor, Copilot, Gemini CLI, OpenCode. Not by Codex.",
    );
  });

  it("names one or two readers by their short names", () => {
    expect(cell(["claude", "opencode"])).toHaveTextContent(
      "Claude and OpenCode",
    );
  });

  it("says No agent when nobody gets it", () => {
    const who = cell([]);
    expect(who).toHaveTextContent("No agent");
    expect(who).toHaveAccessibleName("No agent reads it");
  });
});
