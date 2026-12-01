import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SidebarInset } from "@/components/ui/sidebar";
import { MAIN_CONTENT_ID } from "@/lib/page-focus";

import ContextLayout from "./context/layout";
import SettingsLayout from "./settings/layout";

const SHELL = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "layout.tsx"),
  "utf8",
);

// The settings layout resets its scroll box on mount, and jsdom has no
// `Element.scrollTo`.
let originalScrollTo: typeof Element.prototype.scrollTo;
beforeEach(() => {
  originalScrollTo = Element.prototype.scrollTo;
  Element.prototype.scrollTo = vi.fn() as typeof Element.prototype.scrollTo;
});
afterEach(() => {
  Element.prototype.scrollTo = originalScrollTo;
});

const renderLayout = (Layout: () => React.ReactNode, at: string) =>
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="*" element={<h1>page</h1>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

describe("one <main> per page", () => {
  it("the context layout adds no landmark of its own", () => {
    renderLayout(ContextLayout, "/knowledge");

    expect(screen.getByRole("heading", { name: "page" })).toBeInTheDocument();
    expect(screen.queryByRole("main")).toBeNull();
  });

  it("the settings layout adds no landmark of its own", () => {
    renderLayout(SettingsLayout, "/settings/workspace/general");

    expect(screen.getByRole("heading", { name: "page" })).toBeInTheDocument();
    expect(screen.queryByRole("main")).toBeNull();
  });

  it("SidebarInset is the <main>, and carries the id it is given", () => {
    render(<SidebarInset id={MAIN_CONTENT_ID}>page</SidebarInset>);

    expect(screen.getByRole("main")).toHaveAttribute("id", MAIN_CONTENT_ID);
  });

  it("the shell gives SidebarInset the skip link's target id", () => {
    expect(SHELL).toMatch(/<SidebarInset\s+id=\{MAIN_CONTENT_ID\}/);
  });

  it("the shell renders the skip link before the sidebar, and moves focus on navigation", () => {
    const skipLink = SHELL.indexOf("<SkipLink />");
    const sidebar = SHELL.indexOf("<SidebarProvider>");

    expect(skipLink).toBeGreaterThan(-1);
    expect(skipLink).toBeLessThan(sidebar);
    expect(SHELL).toContain("useFocusOnNavigate();");
  });
});
