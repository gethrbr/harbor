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
    ["/knowledge", "Vault"],
    ["/knowledge?type=learnings", "Vault"],
    ["/knowledge?type=harbor", "Vault"],
    ["/knowledge?type=notes", "Vault"],
    ["/knowledge?type=skills", "Vault"],
    ["/skills", "Vault"],
    ["/tools", "Vault"],
    ["/blocked", "Blocked commands"],
    ["/changes", "Vault"],
    ["/handoffs", "Vault"],
    ["/review", "Vault"],
    ["/library", "Vault"],
    ["/knowledge/how-tos/how-1", "Vault"],
    ["/library/graph", "Vault"],
    ["/knowledge?view=graph", "Graph"],
  ])("at %s names Memory and lights its %s tab", (pathname, page) => {
    renderAt(pathname);
    expect(screen.getByText("Memory")).toBeTruthy();
    const tabs = screen.getByRole("navigation", { name: "Memory pages" });
    expect([...tabs.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "Vault",
      "Graph",
      "Blocked commands",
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
    ["/changes", "Vault"],
    ["/handoffs", "Vault"],
  ])("at %s lights its Memory tab", (pathname, name) => {
    renderAt(pathname);
    expect(screen.getByText(name)).toBeTruthy();
    expect(screen.queryByRole("navigation", { name })).toBeNull();
  });
});
