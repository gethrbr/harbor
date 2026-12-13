import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AgentThread } from "./model";
import { PanelScroll, PanelSkeleton, thumbFor } from "./panel-frame";
import { ThreadSidePanel } from "./side-panel";

const THREAD: AgentThread = {
  id: "t1",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: null,
  at: "2026-12-11T14:00:00",
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

describe("thumbFor", () => {
  it("draws no thumb when nothing overflows", () => {
    expect(thumbFor(0, 400, 400)).toBeNull();
    expect(thumbFor(0, 300, 400)).toBeNull();
  });

  it("sizes the thumb to the share in view and moves it with the scroll", () => {
    const top = thumbFor(0, 800, 400);
    const bottom = thumbFor(400, 800, 400);
    expect(top).toEqual({ top: 2, height: 198 });
    expect(bottom?.top).toBeCloseTo(2 + 396 - 198);
  });

  it("keeps a long list's thumb big enough to grab", () => {
    expect(thumbFor(0, 100_000, 400)?.height).toBe(24);
  });
});

describe("PanelScroll", () => {
  it("hides the native scrollbar, so no gutter is ever drawn", () => {
    render(
      <PanelScroll label="Changes">
        <p>row</p>
      </PanelScroll>,
    );
    const region = screen.getByRole("region", { name: "Changes" });
    expect(region.style.scrollbarWidth).toBe("none");
  });

  it("shows the thumb while the content scrolls", () => {
    const { container } = render(
      <PanelScroll label="Changes">
        <p>row</p>
      </PanelScroll>,
    );
    const region = screen.getByRole("region", { name: "Changes" });
    Object.defineProperty(region, "scrollHeight", { value: 800 });
    Object.defineProperty(region, "clientHeight", { value: 400 });
    expect(container.querySelector("[aria-hidden]")).toBeNull();
    fireEvent.scroll(region);
    const thumb = container.querySelector<HTMLElement>("[aria-hidden]");
    expect(thumb).not.toBeNull();
    expect(thumb?.className).toContain("opacity-100");
  });
});

describe("PanelSkeleton", () => {
  it("says what it reads to screen readers", () => {
    render(<PanelSkeleton label="Reading the scripts" />);
    expect(screen.getByRole("status")).toHaveTextContent("Reading the scripts");
  });
});

describe("the side panel's tab bar", () => {
  it("never scrolls: it clips, so no scrollbar can show in it", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadSidePanel
          thread={THREAD}
          tab="scripts"
          onTab={vi.fn()}
          running={false}
        />
      </QueryClientProvider>,
    );
    const list = screen.getByRole("tablist");
    expect(list.className).toContain("overflow-hidden");
    expect(list.className).not.toMatch(/overflow-(x-|y-)?(auto|scroll)/);
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab.className).toContain("whitespace-nowrap");
    }
  });
});
