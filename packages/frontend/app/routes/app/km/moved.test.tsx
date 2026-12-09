// Old addresses open their new page with the query kept, and an old Rules
// link to a note waits for the list so it opens on Notes.
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  items: {
    isPending: false,
    data: [
      { id: "n1", source: { kind: "claude-memory" } },
      { id: "r1", source: { kind: "claude-md" } },
    ] as { id: string; source: { kind: string } }[] | undefined,
  },
}));

vi.mock("@/components/km/api", () => ({
  useKnowledgeItems: () => hoisted.items,
}));

import MovedRoute from "./moved";

function Where(): React.ReactElement {
  const { pathname, search } = useLocation();
  return <p role="status">{`${pathname}${search}`}</p>;
}

function renderAt(url: string): void {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        {[
          "/overview",
          "/instructions",
          "/memory",
          "/graph",
          "/history",
          "/guardrails",
          "/knowledge/skills",
          "/skills",
          "/cost",
          "/machines",
          "/settings/workspace/general",
          "/settings/workspace/brain",
          "/settings/workspace/spaces",
        ].map((path) => (
          <Route key={path} path={path} element={<MovedRoute />} />
        ))}
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("old addresses", () => {
  it.each([
    ["/overview?finding=f1", "/fix?finding=f1"],
    ["/history?agent=codex", "/changes?agent=codex"],
    ["/guardrails", "/blocked"],
    ["/instructions", "/knowledge"],
    ["/instructions?repo=web", "/knowledge?repo=web"],
    ["/instructions?type=harbor", "/knowledge?type=learnings"],
    ["/memory?kind=feedback", "/knowledge?kind=feedback&type=notes"],
    ["/graph", "/knowledge?view=graph"],
    ["/graph?type=notes&repo=web", "/knowledge?view=graph&type=notes&repo=web"],
    ["/knowledge/skills?agent=codex", "/knowledge?type=skills&agent=codex"],
    ["/skills?unused=1", "/knowledge?type=skills&unused=1"],
    ["/cost?agent=codex", "/tools?agent=codex"],
    ["/machines", "/agents"],
    ["/settings/workspace/general", "/settings/agents"],
    ["/settings/workspace/brain", "/settings/agents"],
    ["/settings/workspace/spaces", "/spaces"],
    ["/settings/workspace/spaces#outside-repos", "/spaces?open=outside-repos"],
    ["/instructions?item=n1", "/knowledge?item=n1&type=notes"],
    ["/instructions?item=r1", "/knowledge?item=r1"],
  ])("%s lands on %s", (from, to) => {
    renderAt(from);
    expect(screen.getByRole("status").textContent).toBe(to);
  });

  it("waits for the list before sending a rule's link", () => {
    hoisted.items = { isPending: true, data: undefined };
    renderAt("/instructions?item=n1");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
