import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Convention } from "@/lib/api/conventions";

const updateMutate = vi.fn();
vi.mock("@/lib/api/conventions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useUpdateConvention: () => ({ mutate: updateMutate, isPending: false }),
  useCreateConvention: () => ({ mutate: vi.fn(), isPending: false }),
  useArchiveConvention: () => ({ mutate: vi.fn(), isPending: false }),
}));
const AGENT_PROPOSAL = { id: "rec_1", sourceType: null, provenance: null };
const useRecommendation = vi.fn(() => ({
  data: AGENT_PROPOSAL,
  isLoading: false,
}));
vi.mock("@/lib/api/recommendations", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRecommendation: () => useRecommendation(),
}));
vi.mock("@/lib/api/context-overview", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAtomUsage: () => ({ data: undefined, isLoading: false }),
  useReviewCatches: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("@/lib/api/space-reach", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSpaceReach: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("./owner-picker", () => ({ OwnerPicker: () => null }));
vi.mock("./origin-block", () => ({ OriginBlock: () => null }));
vi.mock("../_overview/audit-activity", () => ({ AuditActivity: () => null }));

const { RuleDetailDrawer } = await import("./rule-detail-drawer");

const TWO_DAYS_AGO = new Date(Date.now() - 2 * 86_400_000).toISOString();

const rule = (autoProvisional: boolean): Convention =>
  ({
    id: "conv_1",
    body: "Run the migrations before the seed script",
    category: "WORKFLOW",
    source: "CORRECTION",
    status: "ACTIVE",
    kind: "GOTCHA",
    context: null,
    injectionCount: 0,
    scopeLevel: "WORKSPACE",
    workspaceId: "ws_1",
    spaceId: null,
    spaceIds: [],
    createdById: "usr_1",
    ownerId: "usr_1",
    lastReviewedAt: null,
    expiresAt: null,
    recommendationId: "rec_1",
    agentRole: null,
    alwaysInject: false,
    autoApproved: true,
    autoProvisional,
    createdBy: { id: "usr_1", name: "Dana", email: "dana@example.com" },
    owner: null,
    space: null,
    recommendation: null,
    knowledgeSource: null,
    // Relative to now, so "Current · added 2d ago" never ages into a
    // "Needs review" as the calendar moves.
    createdAt: TWO_DAYS_AGO,
    updatedAt: "2026-10-01T10:00:00.000Z",
  }) as unknown as Convention;

function renderDrawer(convention: Convention) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <RuleDetailDrawer
          open
          onOpenChange={() => {}}
          convention={convention}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("an agent rule nobody reviewed", () => {
  beforeEach(() => {
    updateMutate.mockClear();
    useRecommendation.mockClear();
  });

  it("reads like any other rule, with no warning line", () => {
    renderDrawer(rule(true));

    expect(screen.queryByText(/Recorded by an agent/)).not.toBeInTheDocument();
    expect(screen.getByText("Current · added 2d ago")).toBeInTheDocument();
  });

  // An archived rule read "Current", in green, beside "Status: Archived".
  it("says nothing about being current once the rule is archived", () => {
    renderDrawer({ ...rule(true), status: "ARCHIVED" });

    expect(screen.queryByText(/^Current ·/)).not.toBeInTheDocument();
  });

  it("does not fetch the proposal behind it to decide", () => {
    // The fetch existed only to tell an agent's rule from a connector's for
    // the warning. With the warning gone it would be a request for nothing.
    renderDrawer(rule(true));

    expect(useRecommendation).not.toHaveBeenCalled();
  });

  it("still offers no Mark reviewed button", () => {
    renderDrawer(rule(true));

    expect(
      screen.queryByRole("button", { name: "Mark reviewed" }),
    ).not.toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });
});
