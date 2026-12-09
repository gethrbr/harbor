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
    // What Harbor learned, waiting for you, and its library are Learnings.
    ["/review", "Learnings"],
    ["/library", "Learnings"],
    ["/knowledge/how-tos/how-1", "Learnings"],
    // Harbor's own graph sits with what it learned, under the library.
    ["/library/graph", "Learnings"],
  ])("at %s names the open page, %s, with no row of tabs", (pathname, page) => {
    renderAt(pathname);
    // The bar names the page as its sidebar row does, once.
    expect(screen.getByText(page, { selector: "[aria-current]" })).toBeTruthy();
    // The sidebar has a row per page: the bar repeats none of them as tabs.
    expect(screen.queryByRole("navigation", { name: "Knowledge" })).toBeNull();
    expect(document.querySelectorAll("a")).toHaveLength(0);
  });

  it.each([
    ["/knowledge", "Rules files"],
    ["/knowledge?type=notes", "Agent memory"],
    ["/tools", "Tools"],
  ])(
    "at %s the bar is one line: the name %s, with no count or description under it",
    (pathname, page) => {
      renderAt(pathname);
      // The name is the bar's one item.
      const bar = screen.getByRole("navigation");
      expect(
        [...bar.querySelectorAll("li")].map((item) => item.textContent),
      ).toEqual([page]);
      expect(document.querySelector("p")).toBeNull();
      expect(screen.queryByText(/\d[\d,]* (rules|notes)/)).toBeNull();
    },
  );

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
