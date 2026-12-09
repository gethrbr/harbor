import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Convention } from "@/lib/api/conventions";

const createMutate = vi.fn();
vi.mock("@/lib/api/conventions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useUpdateConvention: () => ({ mutate: vi.fn(), isPending: false }),
  useCreateConvention: () => ({ mutate: createMutate, isPending: false }),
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

const rule = (): Convention =>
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
  }) as unknown as Convention;

function renderDrawer(convention: Convention | null = null) {
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <RuleDetailDrawer
          open
          onOpenChange={onOpenChange}
          convention={convention}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onOpenChange };
}

const body = () => screen.getByRole("textbox", { name: /body|rule/i });
const pressEscape = () =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
const question = () =>
  screen.queryByRole("alertdialog", { name: "Discard this draft?" });

beforeEach(() => {
  createMutate.mockReset();
});

describe("Write a rule: closing over a draft", () => {
  it("keeps the drawer open on Escape and asks", () => {
    const { onOpenChange } = renderDrawer();
    fireEvent.change(body(), {
      target: { value: "Never run prisma migrate reset" },
    });

    pressEscape();

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(question()).toBeInTheDocument();
    expect(
      screen.getByDisplayValue("Never run prisma migrate reset"),
    ).toBeInTheDocument();
  });

  it("closes on Discard", () => {
    const { onOpenChange } = renderDrawer();
    fireEvent.change(body(), { target: { value: "half a rule" } });
    pressEscape();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("asks from Cancel when something was typed", () => {
    const { onOpenChange } = renderDrawer();
    fireEvent.change(body(), { target: { value: "half a rule" } });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(question()).toBeInTheDocument();
  });

  it("closes an empty drawer straight away", () => {
    const { onOpenChange } = renderDrawer();

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(question()).not.toBeInTheDocument();
  });

  // Opening a rule to read it and leaving is not a draft.
  it("closes an untouched edit straight away", () => {
    const { onOpenChange } = renderDrawer(rule());

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(question()).not.toBeInTheDocument();
  });

  it("never asks once the rule is saved", () => {
    const { onOpenChange } = renderDrawer();
    fireEvent.change(body(), {
      target: { value: "Every new endpoint ships with its test" },
    });

    fireEvent.click(screen.getByRole("button", { name: /create rule/i }));
    const [, options] = createMutate.mock.calls[0] as [
      unknown,
      { onSuccess: () => void },
    ];
    options.onSuccess();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(question()).not.toBeInTheDocument();
  });
});

describe("Write a rule: the minimum is said", () => {
  const createButton = () =>
    screen.getByRole("button", { name: "Create rule" });

  it("says the floor under the field and on the dead Create", () => {
    renderDrawer();
    fireEvent.change(body(), { target: { value: "Nope" } });

    expect(screen.getByText("At least 5 characters")).toBeInTheDocument();
    expect(body()).toHaveAttribute("aria-describedby", "rule-body-min");
    expect(createButton()).toBeDisabled();
    expect(createButton().closest("[data-reason]")).toHaveAttribute(
      "data-reason",
      "At least 5 characters",
    );

    fireEvent.click(createButton());
    expect(createMutate).not.toHaveBeenCalled();
  });

  it("drops the line once the rule is long enough", () => {
    renderDrawer();
    fireEvent.change(body(), { target: { value: "Never force-push" } });

    expect(screen.queryByText("At least 5 characters")).not.toBeInTheDocument();
    expect(body()).not.toHaveAttribute("aria-describedby");
    expect(createButton()).not.toHaveAttribute("aria-disabled");
  });
});
