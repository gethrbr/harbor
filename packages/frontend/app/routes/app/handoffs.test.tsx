// Handoffs opens a row the way every page does: in the side pane beside the
// list (`km/side-pane.tsx`), never in a sheet over it.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderAt } from "@/components/km/test-kit";
import type { HandoffRow } from "@/lib/api/handoffs";

import HandoffsPage from "./handoffs";

const hoisted = vi.hoisted(() => ({ cancel: vi.fn() }));

function row(over: Partial<HandoffRow>): HandoffRow {
  return {
    id: "h1",
    goal: "Finish the knowledge manager",
    note: "## Done\nThe pane.\n\n## Next\nTest it.",
    repo: "github.com/acme/harbor",
    branch: "km/s5",
    headSha: "c4f36ef0000000",
    vendor: "claude",
    createdAt: new Date().toISOString(),
    offerUntil: new Date(Date.now() + 86_400_000).toISOString(),
    pickedAt: null,
    pickedVendor: null,
    cancelledAt: null,
    gitState: null,
    from: { id: "u1", name: "You" },
    to: null,
    pickedByMe: false,
    ...over,
  };
}

const ROWS: HandoffRow[] = [
  row({}),
  row({
    id: "h2",
    goal: "Ship the receipt fix",
    pickedAt: new Date().toISOString(),
    pickedVendor: "claude",
  }),
];

vi.mock("@/lib/api/handoffs", () => ({
  HANDOFFS_CAP: 100,
  useHandoffs: () => ({
    data: ROWS,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useCancelHandoff: () => ({ isPending: false, mutate: hoisted.cancel }),
}));

vi.mock("./context/_components/harbor-page", () => ({
  HarborPage: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

const routes = [{ path: "/handoffs", element: <HandoffsPage /> }];

describe("Handoffs", () => {
  it("opens a handoff in the side pane beside the list, and closes it", async () => {
    renderAt("/handoffs", routes);
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Finish the knowledge manager/,
      }),
    );
    const pane = await screen.findByRole("complementary", {
      name: "Finish the knowledge manager",
    });
    expect(within(pane).getByText("Handoff")).toBeTruthy();
    expect(
      within(pane).getByRole("region", { name: "Next" }),
    ).toHaveTextContent("Test it.");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(within(pane).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
  });

  it("withdraws a waiting handoff from the pane's footer", async () => {
    renderAt("/handoffs?id=h1", routes);
    const pane = await screen.findByRole("complementary", {
      name: "Finish the knowledge manager",
    });
    fireEvent.click(within(pane).getByRole("button", { name: "Withdraw" }));
    expect(hoisted.cancel).toHaveBeenCalledWith("h1");
  });

  it("offers no Withdraw once a handoff was picked up", async () => {
    renderAt("/handoffs?id=h2", routes);
    const pane = await screen.findByRole("complementary", {
      name: "Ship the receipt fix",
    });
    expect(within(pane).queryByRole("button", { name: "Withdraw" })).toBeNull();
  });

  it("closes the pane on Esc", async () => {
    renderAt("/handoffs?id=h1", routes);
    await screen.findByRole("complementary");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
  });
});
