/**
 * a rule's end date in the drawer.
 *
 * The daily expiry sweep archives a rule once its `expiresAt` passes, so this
 * row is a delete scheduled by a person. Two things it must never do: rewrite a
 * date nobody touched (the PATCH carries it only when it changed), and lose the
 * way back to "never" (Clear sends `null`, which the server reads as *no end
 * date*, where an omitted field would leave the old one in place).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Convention } from "@/lib/api/conventions";

const updateMutate = vi.fn();
vi.mock("@/lib/api/conventions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useUpdateConvention: () => ({ mutate: updateMutate, isPending: false }),
  useCreateConvention: () => ({ mutate: vi.fn(), isPending: false }),
  useArchiveConvention: () => ({ mutate: vi.fn(), isPending: false }),
}));
// Network hooks only, the way `write-it-deeplink.test.tsx` stubs them.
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

const rule = (expiresAt: string | null): Convention =>
  ({
    id: "conv_1",
    body: "The staging database is read-only",
    category: "WORKFLOW",
    source: "EXTRACTED",
    status: "ACTIVE",
    kind: "CONVENTION",
    context: null,
    injectionCount: 0,
    scopeLevel: "WORKSPACE",
    workspaceId: "ws_1",
    spaceId: null,
    spaceIds: [],
    createdById: "usr_1",
    ownerId: "usr_1",
    lastReviewedAt: null,
    expiresAt,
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
  }) as unknown as Convention;

function renderDrawer(convention: Convention, readOnly = false) {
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

/** What the drawer's Save handed the update mutation. */
function savedData(): Record<string, unknown> {
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(updateMutate).toHaveBeenCalledTimes(1);
  return (updateMutate.mock.calls[0][0] as { data: Record<string, unknown> })
    .data;
}

/** The calendar's square for a day of the month it is showing. */
function day(date: number): HTMLElement {
  return screen.getByRole("gridcell", { name: String(date) });
}

describe("the Expires row", () => {
  beforeEach(() => {
    updateMutate.mockClear();
    // Only `Date`: the calendar opens on "today" and greys the days before
    // it, so the month on screen has to be known. Timers stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2099-01-10T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the stored day and does not resend it untouched", () => {
    renderDrawer(rule("2099-10-08T23:59:59.999Z"));

    expect(screen.getByLabelText("Expires")).toHaveTextContent("8 Oct 2099");
    expect("expiresAt" in savedData()).toBe(false);
  });

  it("reads No expiry on a rule with no end date", () => {
    renderDrawer(rule(null));

    expect(screen.getByLabelText("Expires")).toHaveTextContent("No expiry");
  });

  it("sends the end of a newly picked day", () => {
    renderDrawer(rule(null));

    fireEvent.click(screen.getByLabelText("Expires"));
    fireEvent.click(day(15));

    // Picking closes the calendar and the trigger reads the day.
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Expires")).toHaveTextContent("15 Jan 2099");
    expect(savedData().expiresAt).toBe("2099-01-15T23:59:59.999Z");
  });

  // The server refuses a day already gone; the calendar must not offer one.
  it("does not offer a day before today", () => {
    renderDrawer(rule(null));

    fireEvent.click(screen.getByLabelText("Expires"));

    expect(day(9)).toBeDisabled();
    expect(day(10)).toBeEnabled();
  });

  // The falsifier: Clear must reach the server as null, not as an omission
  // that keeps the old date and archives the rule anyway.
  it("clears to never with an explicit null", () => {
    renderDrawer(rule("2099-10-08T23:59:59.999Z"));

    fireEvent.click(screen.getByLabelText("Expires"));
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    expect(screen.getByLabelText("Expires")).toHaveTextContent("No expiry");
    expect(savedData().expiresAt).toBeNull();
  });

  it("reads Never to someone who cannot edit a rule with no end date", () => {
    renderDrawer(rule(null), true);

    expect(screen.getByText("Never")).toBeInTheDocument();
    expect(screen.queryByLabelText("Expires")).not.toBeInTheDocument();
  });
});
