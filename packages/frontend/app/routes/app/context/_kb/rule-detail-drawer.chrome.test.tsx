import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { Convention } from "@/lib/api/conventions";

vi.mock("@/lib/api/conventions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useUpdateConvention: () => ({ mutate: vi.fn(), isPending: false }),
  useCreateConvention: () => ({ mutate: vi.fn(), isPending: false }),
  useArchiveConvention: () => ({ mutate: vi.fn(), isPending: false }),
}));
// Network hooks only, as `rule-detail-drawer.expires.test.tsx` stubs them.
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

const rule = (over: Partial<Convention> = {}): Convention =>
  ({
    id: "conv_1",
    body: "The staging database is read-only",
    category: "WORKFLOW",
    source: "MANUAL",
    status: "ACTIVE",
    kind: "CONVENTION",
    context: null,
    injectionCount: 0,
    scopeLevel: "WORKSPACE",
    workspaceId: "ws_1",
    spaceId: null,
    spaceIds: [],
    createdById: "usr_1",
    ownerId: null,
    lastReviewedAt: null,
    expiresAt: null,
    recommendationId: null,
    agentRole: null,
    alwaysInject: false,
    autoApproved: false,
    autoProvisional: false,
    createdBy: { id: "usr_1", name: "Dana", email: "dana@example.com" },
    owner: null,
    space: null,
    recommendation: null,
    knowledgeSource: null,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-01T10:00:00.000Z",
    ...over,
  }) as unknown as Convention;

function renderDrawer(convention: Convention | null, readOnly = false) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <RuleDetailDrawer
          open
          onOpenChange={() => {}}
          convention={convention}
          readOnly={readOnly}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the rule drawer's title", () => {
  it.each([
    ["CONVENTION", "Rule"],
    ["GOTCHA", "Gotcha"],
    ["PATTERN", "Pattern"],
  ] as const)("names a %s by its kind", (kind, title) => {
    renderDrawer(rule({ kind } as Partial<Convention>));
    expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument();
    expect(screen.queryByText(/^Edit /)).not.toBeInTheDocument();
  });

  it("names a pinned rule Always-on, as the list does", () => {
    renderDrawer(rule({ alwaysInject: true }));
    expect(
      screen.getByRole("dialog", { name: "Always-on" }),
    ).toBeInTheDocument();
  });

  it("says the same noun to someone who can only read it", () => {
    renderDrawer(rule({ kind: "GOTCHA" } as Partial<Convention>), true);
    expect(screen.getByRole("dialog", { name: "Gotcha" })).toBeInTheDocument();
    expect(screen.queryByText(/^View /)).not.toBeInTheDocument();
  });

  // There is no item yet, so the create says what it does.
  it("keeps the create's verb", () => {
    renderDrawer(null);
    expect(
      screen.getByRole("dialog", { name: "Write a rule" }),
    ).toBeInTheDocument();
  });
});

describe("opening the rule drawer", () => {
  it("does not put the cursor in the text", () => {
    renderDrawer(rule());
    const body = screen.getByRole("textbox", { name: "Rule" });
    expect(body).toHaveValue("The staging database is read-only");
    expect(document.activeElement).not.toBe(body);
  });
});
