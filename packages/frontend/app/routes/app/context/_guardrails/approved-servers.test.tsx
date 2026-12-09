import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderAt } from "@/components/km/test-kit";
import type { Guardrail } from "@/lib/api/guardrails";

import { ApprovedServers } from "./approved-servers";

const hoisted = vi.hoisted(() => ({ edit: vi.fn() }));

vi.mock("@/lib/api/guardrails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/guardrails")>()),
  useEditApprovedServers: () => ({ mutate: hoisted.edit, isPending: false }),
  useSetGuardrailMode: () => ({ mutate: vi.fn() }),
  useApprovedServers: () => ({
    data: {
      guardrail: null,
      servers: ["mcp.linear.app"],
      offList: [
        {
          name: "mcp.stranger.dev",
          stopped: 0,
          counted: 3,
          lastAt: "2026-12-06T00:00:00.000Z",
          approvable: true,
        },
      ],
    },
  }),
}));

const LIST: Guardrail = {
  id: "g-mcp",
  workspaceId: "w1",
  spaceId: null,
  title: "Only approved tool servers",
  matcher: { id: "mcp-approved-servers", mcpApproved: ["mcp.linear.app"] },
  mode: "OBSERVE",
  origin: "AUTHORED",
  evidence: null,
  remedy: null,
  matcherChangedAt: null,
  conventionId: null,
  convention: null,
  promotedAt: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  _count: { fires: 3 },
};

function open(): void {
  renderAt("/guardrails", [
    { path: "/guardrails", element: <ApprovedServers guardrail={LIST} /> },
  ]);
}

describe("Tool servers", () => {
  it("is one table with a status per server, and no buttons on the rows", () => {
    open();
    const row = (name: string): HTMLElement =>
      screen
        .getByRole("button", { name: `Details for ${name}` })
        .closest("li") as HTMLElement;
    expect(
      within(row("Harbor")).getByText("Always allowed"),
    ).toBeInTheDocument();
    expect(
      within(row("mcp.linear.app")).getByText("Allowed"),
    ).toBeInTheDocument();
    expect(
      within(row("mcp.stranger.dev")).getByText("Not allowed, still runs"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("allows or removes a server from its pane", () => {
    open();
    fireEvent.click(
      screen.getByRole("button", { name: "Details for mcp.stranger.dev" }),
    );
    let pane = screen.getByRole("complementary", { name: "mcp.stranger.dev" });
    fireEvent.click(
      within(pane).getByRole("button", { name: "Allow mcp.stranger.dev" }),
    );
    expect(hoisted.edit).toHaveBeenCalledWith({ add: "mcp.stranger.dev" });

    fireEvent.click(
      screen.getByRole("button", { name: "Details for mcp.linear.app" }),
    );
    pane = screen.getByRole("complementary", { name: "mcp.linear.app" });
    fireEvent.click(
      within(pane).getByRole("button", { name: "Remove mcp.linear.app" }),
    );
    expect(hoisted.edit).toHaveBeenCalledWith(
      { remove: "mcp.linear.app" },
      expect.anything(),
    );
  });
});
