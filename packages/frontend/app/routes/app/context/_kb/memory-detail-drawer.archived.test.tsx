/**
 * An archived memory read "Current", in green, beside "Status: Archived". The
 * line is about whether a live item still holds, so only a live one shows it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { Fact } from "@/lib/api/facts";

vi.mock("@/lib/api/facts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCreateFact: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateFact: () => ({ mutate: vi.fn(), isPending: false }),
  useArchiveFact: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/api/archive-undo", () => ({ useArchiveUndo: () => vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key.split(".").pop() ?? key }),
}));
vi.mock("./owner-picker", () => ({ OwnerPicker: () => null }));
vi.mock("./origin-block", () => ({ OriginBlock: () => null }));

const { MemoryDetailDrawer } = await import("./memory-detail-drawer");

const TWO_DAYS_AGO = new Date(Date.now() - 2 * 86_400_000).toISOString();

const memory = (status: Fact["status"]): Fact =>
  ({
    id: "mem_1",
    name: "A workspace fact",
    description: "What the fact is about",
    content: "The fact itself, in a sentence.",
    type: "PROJECT",
    category: "OTHER",
    source: "MANUAL",
    status,
    injectionCount: 0,
    scopeLevel: "WORKSPACE",
    workspaceId: "ws_1",
    spaceId: null,
    createdById: "usr_1",
    ownerId: null,
    owner: null,
    lastReviewedAt: null,
    createdAt: TWO_DAYS_AGO,
    updatedAt: TWO_DAYS_AGO,
  }) as unknown as Fact;

function renderDrawer(item: Fact) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <MemoryDetailDrawer open onOpenChange={vi.fn()} memory={item} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the memory drawer's verification line", () => {
  it("shows on a live memory", () => {
    renderDrawer(memory("ACTIVE"));

    expect(screen.getByText("Current · added 2d ago")).toBeInTheDocument();
  });

  // MUTATION: drop the status check in the drawer and it goes red.
  it("is gone from an archived one", () => {
    renderDrawer(memory("ARCHIVED"));

    expect(screen.queryByText(/^Current ·/)).not.toBeInTheDocument();
    expect(screen.queryByText("Verification")).not.toBeInTheDocument();
  });
});
