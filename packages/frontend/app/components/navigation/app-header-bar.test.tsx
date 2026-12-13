import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/context-inbox-count", () => ({
  useContextInboxCount: () => 0,
}));
vi.mock("@/hooks/use-scroll-edge", () => ({
  useScrollEdge: () => () => {},
}));

import { AppHeaderBar } from "./app-header-bar";

function renderAt(pathname: string): void {
  render(
    <MemoryRouter initialEntries={[pathname]}>
      <Routes>
        <Route path="*" element={<AppHeaderBar />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("AppHeaderBar", () => {
  it.each([
    ["/knowledge", "Rules files"],
    ["/knowledge?type=learnings", "Learnings"],
    ["/knowledge?type=harbor", "Learnings"],
    ["/knowledge?type=notes", "Agent memory"],
    ["/knowledge?type=skills", "Skills"],
    ["/skills", "Skills"],
    ["/tools", "Tools"],
    ["/blocked", "Blocked commands"],
    ["/changes", "Changes"],
    ["/handoffs", "Handoffs"],
    // What Harbor learned, waiting for you, and its library are Learnings.
    ["/review", "Learnings"],
    ["/library", "Learnings"],
    ["/knowledge/how-tos/how-1", "Learnings"],
    ["/library/graph", "Learnings"],
  ])("at %s names Memory and lights its %s tab", (pathname, page) => {
    renderAt(pathname);
    expect(screen.getByText("Memory")).toBeTruthy();
    const tabs = screen.getByRole("navigation", { name: "Memory pages" });
    expect([...tabs.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "Learnings",
      "Rules files",
      "Agent memory",
      "Skills",
      "Tools",
      "Blocked commands",
      "Handoffs",
      "Changes",
      "Graph",
    ]);
    expect(
      [...tabs.querySelectorAll("[aria-current=page]")].map(
        (a) => a.textContent,
      ),
    ).toEqual([page]);
  });

  it.each([
    ["/projects", "Overview"],
    ["/spaces", "Spaces"],
    ["/coverage", "Who gets what"],
  ])("at %s names Projects and lights its %s tab", (pathname, page) => {
    renderAt(pathname);
    const tabs = screen.getByRole("navigation", { name: "Projects pages" });
    expect(
      [...tabs.querySelectorAll("[aria-current=page]")].map(
        (a) => a.textContent,
      ),
    ).toEqual([page]);
  });

  it("keeps the picked project on every tab", () => {
    renderAt("/knowledge?project=web");
    const tabs = screen.getByRole("navigation", { name: "Memory pages" });
    for (const a of tabs.querySelectorAll("a")) {
      expect(a.getAttribute("href")).toContain("project=web");
    }
  });

  it.each(["/fix", "/fix?finding=f1"])(
    "at %s says To fix once, with no tabs (fresh-eyes F3)",
    (pathname) => {
      renderAt(pathname);
      expect(screen.getAllByText("To fix")).toHaveLength(1);
      expect(screen.queryByRole("navigation", { name: "To fix" })).toBeNull();
    },
  );

  it.each(["/knowledge", "/knowledge?type=notes", "/library"])(
    "at %s the bar has no List | Graph switch: the page draws its own",
    (pathname) => {
      renderAt(pathname);
      expect(screen.queryByRole("tablist", { name: "Show as" })).toBeNull();
    },
  );

  it.each(["/fix", "/blocked", "/skills", "/tools"])(
    "at %s there is no List | Graph switch",
    (pathname) => {
      renderAt(pathname);
      expect(screen.queryByRole("tablist", { name: "Show as" })).toBeNull();
    },
  );

  it.each([
    ["/blocked", "Blocked commands"],
    ["/changes", "Changes"],
    ["/handoffs", "Handoffs"],
  ])("at %s names the page with no tabs", (pathname, name) => {
    renderAt(pathname);
    expect(screen.getByText(name)).toBeTruthy();
    expect(screen.queryByRole("navigation", { name })).toBeNull();
  });
});
