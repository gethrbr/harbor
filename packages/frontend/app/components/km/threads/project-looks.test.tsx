import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatHeaderMeta } from "./chat-header-meta";
import type { AgentThread } from "./model";
import {
  assignProjectColours,
  PROJECT_LOOKS_KEY,
  projectColour,
  readFocus,
  resetProjectLooksForTests,
  setProjectColour,
  writeFocus,
} from "./project-looks";
import { projectLetter } from "./project-mark";
import { needsYouElsewhere } from "./thread-inbox";
import { ThreadList } from "./thread-list";

const NOW = new Date("2026-12-14T12:00:00.000Z");

function thread(id: string, overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor-cloud",
    branch: "main",
    cwd: "/Users/me/harbor",
    at: "2026-12-14T11:10:00.000Z",
    prompts: [{ text: `words of ${id}`, at: "2026-12-14T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    title: `words of ${id}`,
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.removeItem(PROJECT_LOOKS_KEY);
  resetProjectLooksForTests();
});

afterEach(() => {
  window.localStorage.removeItem(PROJECT_LOOKS_KEY);
  resetProjectLooksForTests();
});

describe("project colours", () => {
  it("gives the first eight projects eight different colours, and keeps them", () => {
    const projects = ["a", "b", "c", "d", "e", "f", "g", "h"];
    assignProjectColours(projects);
    const colours = projects.map(projectColour);
    expect(new Set(colours).size).toBe(8);
    // A restart reads the same colours back.
    resetProjectLooksForTests();
    expect(projects.map(projectColour)).toEqual(colours);
  });

  it("gives a new project the colour fewest projects have", () => {
    assignProjectColours(["sway"]);
    setProjectColour("sway", 1);
    assignProjectColours(["harbor-cloud"]);
    expect(projectColour("harbor-cloud")).toBe(0);
    assignProjectColours(["gtm"]);
    expect(projectColour("gtm")).toBe(2);
  });

  it("keeps a colour you picked", () => {
    assignProjectColours(["sway"]);
    setProjectColour("sway", 5);
    assignProjectColours(["sway", "harbor-cloud"]);
    resetProjectLooksForTests();
    expect(projectColour("sway")).toBe(5);
  });

  it("shows a project's first letter or digit", () => {
    expect(projectLetter("sway")).toBe("S");
    expect(projectLetter("_harbor")).toBe("H");
    expect(projectLetter("3d-site")).toBe("3");
  });
});

describe("Focus", () => {
  it("holds the focused project across restarts", () => {
    expect(readFocus()).toBeNull();
    writeFocus("sway");
    resetProjectLooksForTests();
    expect(readFocus()).toBe("sway");
    writeFocus(null);
    resetProjectLooksForTests();
    expect(readFocus()).toBeNull();
  });

  it("counts the other projects' chats that need you, most first", () => {
    const counts = needsYouElsewhere(
      [
        thread("1", { repo: "sway" }),
        thread("2", { repo: "harbor-cloud" }),
        thread("3", { repo: "gtm" }),
        thread("4", { repo: "gtm" }),
        thread("5", { repo: null }),
      ],
      "sway",
    );
    expect(counts).toEqual([
      { repo: "gtm", count: 2 },
      { repo: "harbor-cloud", count: 1 },
    ]);
  });

  it("says when another project needs you, and moves Focus there on a click", () => {
    const onFilter = vi.fn();
    render(
      <ThreadList
        threads={[thread("s", { repo: "sway" })]}
        total={2}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: "sway", agent: null }}
        onFilter={onFilter}
        repos={["sway", "harbor-cloud"]}
        agents={["claude"]}
        now={NOW}
        elsewhere={[{ repo: "harbor-cloud", count: 1 }]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Focus: sway" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /1 needs you/ }));
    expect(onFilter).toHaveBeenCalledWith({
      query: "",
      repo: "harbor-cloud",
      agent: null,
    });
  });
});

describe("the project on screen", () => {
  it("starts each row with its project's square", () => {
    // The page gives each project its colour as the list loads.
    assignProjectColours(["sway", "harbor-cloud"]);
    const { container } = render(
      <ThreadList
        threads={[
          thread("s", { repo: "sway" }),
          thread("h", { repo: "harbor-cloud" }),
        ]}
        total={2}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={["sway", "harbor-cloud"]}
        agents={["claude"]}
        now={NOW}
      />,
    );
    const marks = [
      ...container.querySelectorAll<HTMLElement>(
        "[data-thread-id] [data-project-mark]",
      ),
    ];
    expect(marks.map((mark) => mark.textContent)).toEqual(["S", "H"]);
    expect(marks[0]?.querySelector("rect")?.getAttribute("class")).not.toBe(
      marks[1]?.querySelector("rect")?.getAttribute("class"),
    );
  });

  it("names the chat's project in the header", () => {
    const { container } = render(
      <ChatHeaderMeta
        agentId="claude"
        name="Traffic check"
        branch={null}
        tally={null}
        project="sway"
      />,
    );
    expect(
      container.querySelector('[data-header-part="project"]')?.textContent,
    ).toContain("sway");
  });
});
