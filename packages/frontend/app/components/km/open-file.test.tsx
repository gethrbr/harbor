import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { HarborBridge } from "@/lib/api/knowledge-contract";

import { OpenFileButtons } from "./open-file";

const PATH = "/Users/me/.claude/projects/x/memory/note.md";

function show(bridge: HarborBridge | undefined): void {
  window.harbor = bridge;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <OpenFileButtons path={PATH} name="Claude's memory" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function bridge(extra: Partial<HarborBridge> = {}): HarborBridge {
  return {
    scanNow: vi.fn(async () => undefined),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
    ...extra,
  };
}

afterEach(() => {
  window.harbor = undefined;
});

describe("Open the file", () => {
  // A .md opened by the OS default went to Xcode on Roei's Mac.
  it("names the chosen editor and opens the file through the app", async () => {
    const harbor = bridge({
      editors: vi.fn(async () => ({
        found: ["Cursor", "TextEdit"],
        chosen: "Cursor",
      })),
      revealPath: vi.fn(),
    });
    show(harbor);
    const open = await screen.findByRole("button", {
      name: "Open in Cursor: Claude's memory",
    });
    fireEvent.click(open);
    expect(harbor.openPath).toHaveBeenCalledWith(PATH);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Show in the file manager: Claude's memory",
      }),
    );
    expect(harbor.revealPath).toHaveBeenCalledWith(PATH);
  });

  it("says Open the file on an app that cannot name its editor", () => {
    show(bridge());
    expect(
      screen.getByRole("button", { name: "Open the file: Claude's memory" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Show in the file manager/ }),
    ).toBeNull();
  });
});
