import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ContextQueueRow,
  ContextQueues,
} from "../../../../lib/api/context-queues";
import { type User, type Workspace } from "../../../../lib/types/interfaces";

const useContextQueues = vi.fn();
const confirmMutate = vi.fn();
const keepMutate = vi.fn();
const retireMutate = vi.fn();
vi.mock("../../../../lib/api/context-queues", () => ({
  useContextQueues: () => useContextQueues(),
  useConfirmQueueRow: () => ({
    mutate: confirmMutate,
    isPending: false,
    variables: undefined,
  }),
  useKeepQueueRow: () => ({
    mutate: keepMutate,
    isPending: false,
    variables: undefined,
  }),
  useRetireQueueRow: () => ({
    mutate: retireMutate,
    isPending: false,
    variables: undefined,
  }),
}));

let currentUser: User | null = null;
let currentWorkspace: Workspace | null = null;

vi.mock("../../../../stores/user", () => ({
  useUserStore: (select: (s: { user: User | null }) => unknown) =>
    select({ user: currentUser }),
}));
vi.mock("../../../../stores/workspaces", () => ({
  useWorkspaceStore: (
    select: (s: { activeWorkspace: Workspace | null }) => unknown,
  ) => select({ activeWorkspace: currentWorkspace }),
}));

const oneWorkspace = (): Workspace =>
  ({ id: "w1", spaces: [] }) as unknown as Workspace;

const { StaleQueuesSection } = await import("./stale-queues");

function row(over: Partial<ContextQueueRow> = {}): ContextQueueRow {
  return {
    id: "c1",
    kind: "CONVENTION",
    title: "Always use named exports",
    scopeLevel: "workspace",
    spaceId: null,
    ageDays: 120,
    lastReviewedAt: null,
    servingState: "never_served",
    lastCitedAt: null,
    evidence: "never served since it was created",
    ownerId: "u1",
    ownerName: "Dana",
    ...over,
  };
}

function mount(queues: Partial<ContextQueues>) {
  useContextQueues.mockReturnValue({
    data: {
      pruning: [],
      verification: [],
      instrument: { since: "2026-08-01T00:00:00.000Z" },
      ...queues,
    },
  });
  return render(<StaleQueuesSection />);
}

beforeEach(() => {
  confirmMutate.mockClear();
  keepMutate.mockClear();
  retireMutate.mockClear();
  // The default reader can act, so a test about VISIBILITY is never quietly
  // passing because of a permission miss it did not mean to stage.
  currentUser = { id: "u1" } as User;
  currentWorkspace = oneWorkspace();
});

describe("StaleQueuesSection", () => {
  it("renders nothing at all when both lanes are empty", () => {
    const { container } = mount({});
    expect(container).toBeEmptyDOMElement();
  });

  describe("the verification lane is gone", () => {
    it("renders nothing at all for a payload that is only verification rows", () => {
      const { container } = mount({
        verification: [row({ id: "v", title: "Used but unchecked" })],
      });
      expect(container).toBeEmptyDOMElement();
    });

    it("does not count verification rows in the section's own total", () => {
      mount({
        pruning: [row({ id: "p", title: "Nobody served this" })],
        verification: [row({ id: "v1" }), row({ id: "v2" }), row({ id: "v3" })],
      });
      // One pruning row, and the heading says one.
      expect(screen.getByText("1 to look at")).toBeInTheDocument();
      expect(screen.queryByText(/4 to look at/)).not.toBeInTheDocument();
    });
  });

  it("draws no card for the surviving lane when it is empty", () => {
    mount({
      pruning: [row({ id: "u", servingState: "not_measured" })],
      instrument: { since: null },
    });

    // Every row went to "Cannot be judged yet", so the lane holds nothing.
    expect(screen.getByText("Cannot be judged yet")).toBeInTheDocument();
    expect(screen.queryByText("Nobody uses this")).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing here/)).not.toBeInTheDocument();
  });

  it("renders nothing while the query is still in flight", () => {
    useContextQueues.mockReturnValue({ data: undefined });
    const { container } = render(<StaleQueuesSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the pruning lane and nothing of the cut one", () => {
    mount({
      pruning: [row({ id: "p", title: "The unused rule" })],
      verification: [
        row({
          id: "v",
          title: "The unverified rule",
          servingState: "served",
          lastCitedAt: "2026-08-13T12:00:00.000Z",
        }),
      ],
    });
    expect(screen.getByText("Nobody uses this")).toBeInTheDocument();
    expect(screen.getByText("The unused rule")).toBeInTheDocument();
    expect(
      screen.queryByText("Used, never re-checked"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("The unverified rule")).not.toBeInTheDocument();
  });

  it("shows every row under 'Cannot be judged yet' when there is no window", () => {
    mount({
      pruning: [
        row({ id: "a", title: "Measured and unused" }),
        row({ id: "b", title: "Predates the instrument" }),
      ],
      instrument: { since: null },
    });

    expect(screen.getByText("Cannot be judged yet")).toBeInTheDocument();
    expect(screen.getByText("Predates the instrument")).toBeInTheDocument();
    expect(screen.getByText("Measured and unused")).toBeInTheDocument();

    expect(screen.queryByText("Nobody uses this")).not.toBeInTheDocument();
  });

  it("keeps a row the citation instrument never saw in the pruning lane", () => {
    // A row that predates `citation_observations`: the ledger can still judge it.
    mount({
      pruning: [
        row({
          id: "old",
          title: "Written before the instrument",
          servingState: "not_measured",
        }),
      ],
    });

    expect(screen.queryByText("Cannot be judged yet")).not.toBeInTheDocument();
    const prunableLane = screen
      .getByText("Nobody uses this")
      .closest("section") as HTMLElement;
    expect(prunableLane).toHaveTextContent("Written before the instrument");
  });

  it("never prints a digit where usage was not measured", () => {
    mount({
      pruning: [row({ id: "u", servingState: "not_measured", ageDays: 0 })],
    });
    expect(screen.queryByText(/0 uses|never used/i)).toBeNull();
  });

  it("renders an unowned row rather than hiding it", () => {
    mount({
      pruning: [
        row({
          id: "n",
          title: "Nobody's rule",
          ownerId: null,
          ownerName: null,
        }),
      ],
    });
    expect(screen.getByText("Nobody's rule")).toBeInTheDocument();
    expect(screen.getByText(/Unowned/)).toBeInTheDocument();
  });

  it("prints the instrument window with the rows", () => {
    mount({ pruning: [row()] });
    expect(screen.getByText(/since 2026-08-01/)).toBeInTheDocument();
  });

  it("says the instrument has never run rather than implying it always has", () => {
    mount({ pruning: [row()], instrument: { since: null } });
    expect(screen.getByText(/Nothing has recorded/)).toBeInTheDocument();
  });
});

describe("StaleQueuesSection: verbs", () => {
  it("offers Archive on the pruning lane and never Still true", () => {
    mount({ pruning: [row()] });

    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Still true" }),
    ).not.toBeInTheDocument();
  });

  it("never offers Still true now that the lane it belonged to is gone", () => {
    mount({ pruning: [row({ id: "p1" })] });

    expect(
      screen.queryByRole("button", { name: "Still true" }),
    ).not.toBeInTheDocument();
    expect(confirmMutate).not.toHaveBeenCalled();
  });

  it("offers nothing at all on rows that cannot be judged", () => {
    mount({ pruning: [row()], instrument: { since: null } });

    expect(screen.getByText("Cannot be judged yet")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("runs the retire mutation with the row it was clicked on", () => {
    mount({ pruning: [row({ id: "c9" })] });

    fireEvent.click(screen.getByRole("button", { name: "Archive" }));

    expect(retireMutate).toHaveBeenCalledTimes(1);
    expect(retireMutate.mock.calls[0][0].row.id).toBe("c9");
    expect(confirmMutate).not.toHaveBeenCalled();
  });

  it("offers Keep alongside Archive on the pruning lane", () => {
    mount({ pruning: [row()] });

    expect(screen.getByRole("button", { name: "Keep" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
  });

  it("runs the KEEP mutation when Keep is pressed, never confirm or retire", () => {
    mount({ pruning: [row({ id: "c7" })] });

    fireEvent.click(screen.getByRole("button", { name: "Keep" }));

    expect(keepMutate).toHaveBeenCalledTimes(1);
    expect(keepMutate.mock.calls[0][0].row.id).toBe("c7");
    expect(confirmMutate).not.toHaveBeenCalled();
    expect(retireMutate).not.toHaveBeenCalled();
  });
});
