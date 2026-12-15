import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AGENT_IDS } from "@/lib/api/knowledge-contract";

import { AgentLogo } from "./agent-logo";
import { AGENTS } from "./model";

describe("AgentLogo", () => {
  it.each(AGENT_IDS)(
    "%s alone carries its name, as its accessible name and its tooltip",
    (id) => {
      render(<AgentLogo id={id} alone />);
      const logo = screen.getByRole("img", { name: AGENTS[id].name });
      expect(logo).toHaveAttribute("title", AGENTS[id].name);
      expect(logo.querySelector("svg")).toHaveAttribute("aria-hidden");
    },
  );

  it("draws Antigravity, an agent the Threads page runs, with its own name", () => {
    render(<AgentLogo id="antigravity" alone />);
    const logo = screen.getByRole("img", { name: "Antigravity" });
    expect(logo).toHaveAttribute("title", "Antigravity");
    expect(logo.querySelector("svg path")).not.toBeNull();
  });

  it("beside a visible name it is hidden, so the name is not read twice", () => {
    const { container } = render(<AgentLogo id="codex" />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden");
  });

  it("draws at 14, 16 and 20 pixels, never as letters", () => {
    const sizes = [
      [14, "size-3.5"],
      [16, "size-4"],
      [20, "size-5"],
    ] as const;
    for (const [size, cls] of sizes) {
      const { container, unmount } = render(
        <AgentLogo id="claude" size={size} />,
      );
      expect(container.querySelector("svg")).toHaveClass(cls);
      expect(container.textContent).toBe("");
      unmount();
    }
  });
});
