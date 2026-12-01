import { useState } from "react";

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { HeldHowToEdit } from "@/lib/api/how-tos";
import { useWorkspaceStore } from "@/stores/workspaces";

const approveMutate = vi.fn();
const rejectMutate = vi.fn();
let held: HeldHowToEdit[] = [];

vi.mock("@/lib/api/how-tos", () => ({
  useHeldHowToEdits: () => ({ data: held }),
  useApproveHowToRevision: () => ({ mutate: approveMutate, isPending: false }),
  useRejectHowToRevision: () => ({ mutate: rejectMutate, isPending: false }),
}));

vi.mock("../_kb/scope-vocabulary", () => ({
  useScopeVocabulary: () => ({
    levelLabel: (level: string) =>
      level === "WORKSPACE" ? "Workspace" : level,
    midLabel: "Space",
    midLabelPlural: "Spaces",
    midPlaceholder: "Pick a Space",
  }),
}));

import {
  HeldHowToRows,
  type HeldHowToFilter,
  type HeldHowToSelection,
} from "./held-how-to-rows";
import type { ScopeOverride } from "./row-scope-picker";

const edit = (overrides: Partial<HeldHowToEdit> = {}): HeldHowToEdit => ({
  howToId: "h1",
  version: 2,
  title: "Release payments-service",
  whenToUse: "Cutting a new vX.Y.Z release of payments-service",
  heldReason: "url",
  spaceId: "p1",
  spaceName: "Platform",
  liveVersion: 1,
  authorKind: "AGENT",
  author: { id: "u1", name: "Dana Levi", avatarUrl: null },
  createdAt: new Date().toISOString(),
  ...overrides,
});

const ALL: HeldHowToFilter = { query: "", kind: "ALL", source: "ALL" };

function renderRows(filter?: HeldHowToFilter) {
  return renderTree(<HeldHowToRows filter={filter} />);
}

function renderTree(rows: React.ReactNode) {
  return render(
    <MemoryRouter>
      <TooltipProvider>
        <ul>{rows}</ul>
      </TooltipProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  held = [];
  vi.clearAllMocks();
});

describe("HeldHowToRows", () => {
  it("says what waits and why, and links to the page that holds the text", () => {
    held = [edit()];
    renderRows(ALL);

    const link = screen.getByRole("link", {
      name: /Release payments-service.*Version 2 waits because it adds a link/,
    });
    expect(link).toHaveAttribute("href", "/knowledge/how-tos/h1");
    expect(screen.getByText("How-to")).toBeInTheDocument();
    expect(screen.getByText("Dana Levi")).toBeInTheDocument();
    expect(screen.getByText("Platform")).toBeInTheDocument();
  });

  it("approves in one click and hides the row while the write runs", () => {
    held = [edit()];
    renderRows(ALL);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Approve version 2 of Release payments-service",
      }),
    );

    expect(approveMutate).toHaveBeenCalledWith(
      { howToId: "h1", version: 2 },
      expect.objectContaining({ onError: expect.any(Function) }),
    );
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("submits an approval only once when clicked twice before React rerenders", () => {
    held = [edit()];
    renderRows(ALL);

    const approve = screen.getByRole("button", {
      name: "Approve version 2 of Release payments-service",
    });
    fireEvent.click(approve);
    fireEvent.click(approve);

    expect(approveMutate).toHaveBeenCalledTimes(1);
  });

  it("brings the row back when the write fails", () => {
    held = [edit()];
    approveMutate.mockImplementation((_params, options) => options.onError());
    renderRows(ALL);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Approve version 2 of Release payments-service",
      }),
    );

    expect(screen.getByRole("link")).toBeInTheDocument();
  });

  it("asks before it declines, and says what agents keep", () => {
    held = [edit()];
    renderRows(ALL);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Decline version 2 of Release payments-service",
      }),
    );
    expect(rejectMutate).not.toHaveBeenCalled();
    expect(
      screen.getByText("Decline version 2? Agents keep getting version 1."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(rejectMutate).toHaveBeenCalledWith(
      { howToId: "h1", version: 2 },
      expect.anything(),
    );
  });

  it("says agents get nothing when no version went live yet", () => {
    held = [edit({ version: 1, liveVersion: 0 })];
    renderRows(ALL);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Decline version 1 of Release payments-service",
      }),
    );
    expect(
      screen.getByText(
        "Decline version 1? Agents get nothing from this how-to.",
      ),
    ).toBeInTheDocument();
  });

  it("answers the queue's Kind menu, Source menu and search", () => {
    held = [edit()];

    const { unmount } = renderRows({ ...ALL, kind: "HOW_TO" });
    expect(screen.getByRole("link")).toBeInTheDocument();
    unmount();

    for (const filter of [
      { ...ALL, kind: "RULE" },
      { ...ALL, kind: "CONFLICT" },
      { ...ALL, source: "slack" },
      { ...ALL, query: "refunds" },
    ] as HeldHowToFilter[]) {
      const view = renderRows(filter);
      expect(screen.queryByRole("link")).toBeNull();
      view.unmount();
    }

    renderRows({ ...ALL, query: "  PAYMENTS-service " });
    expect(screen.getByRole("link")).toBeInTheDocument();
  });

  it("renders nothing when nothing waits", () => {
    const { container } = renderRows(ALL);
    expect(container.querySelector("li")).toBeNull();
  });
});

describe("HeldHowToRows in the page's selection", () => {
  const KEY = "howto:h1:2";
  const selection = (
    selected: ReadonlySet<string> = new Set(),
  ): HeldHowToSelection => ({
    selected,
    onToggle: vi.fn(),
    onExtend: vi.fn(),
    onDecided: vi.fn(),
  });

  it("draws no box when the page offers no selection", () => {
    held = [edit()];
    renderRows(ALL);

    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("ticks through the page's selection, under the row's own key", () => {
    held = [edit()];
    const page = selection();
    renderTree(<HeldHowToRows filter={ALL} selection={page} />);

    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Release payments-service" }),
    );

    expect(page.onToggle).toHaveBeenCalledWith(KEY);
  });

  it("shows a selected row ticked", () => {
    held = [edit()];
    renderTree(
      <HeldHowToRows filter={ALL} selection={selection(new Set([KEY]))} />,
    );

    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("takes a shift-click as the range, not as a way into the page", () => {
    held = [edit()];
    const page = selection();
    renderTree(<HeldHowToRows filter={ALL} selection={page} />);

    const link = screen.getByRole("link");
    const click = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
    });
    fireEvent(link, click);

    expect(page.onExtend).toHaveBeenCalledWith(KEY);
    expect(page.onToggle).not.toHaveBeenCalled();
    expect(click.defaultPrevented).toBe(true);
  });

  it("hides a row the page's batch has taken, while its Undo is open", () => {
    held = [edit()];
    const { container } = renderTree(
      <HeldHowToRows filter={ALL} hiddenKeys={new Set([KEY])} />,
    );

    expect(container.querySelector("li")).toBeNull();
  });

  it("its own Approve takes the row out of the selection too", () => {
    held = [edit()];
    const page = selection(new Set([KEY]));
    renderTree(<HeldHowToRows filter={ALL} selection={page} />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Approve version 2 of Release payments-service",
      }),
    );

    expect(page.onDecided).toHaveBeenCalledWith(KEY);
  });
});

describe("HeldHowToRows' Space picker", () => {
  // Radix Select reads the pointer-capture API jsdom lacks; the keyboard opens
  // it (`recommendations.scope-source.test.tsx` has the same two helpers).
  const enablePointerEvents = (): void => {
    window.HTMLElement.prototype.hasPointerCapture = () => false;
    window.HTMLElement.prototype.setPointerCapture = () => {};
    window.HTMLElement.prototype.releasePointerCapture = () => {};
  };
  const openPicker = (): void => {
    fireEvent.keyDown(
      screen.getByLabelText("Scope for Release payments-service"),
      { key: "Enter" },
    );
  };

  /** The page's half: it keeps each row's pick until Approve. */
  function PickingRows(): React.ReactElement {
    const [picks, setPicks] = useState<ReadonlyMap<string, ScopeOverride>>(
      new Map(),
    );
    return (
      <HeldHowToRows
        filter={ALL}
        spacePicks={picks}
        onSpacePick={(key, next) =>
          setPicks((prev) => new Map(prev).set(key, next))
        }
      />
    );
  }

  beforeEach(() => {
    enablePointerEvents();
    useWorkspaceStore.setState({
      activeWorkspace: {
        id: "ws_1",
        spaces: [
          { id: "p1", name: "Platform" },
          { id: "p2", name: "Payments" },
        ],
      } as never,
    });
  });

  afterEach(() => {
    useWorkspaceStore.setState({ activeWorkspace: null });
  });

  it("offers the Spaces and never Workspace: a how-to lives in a Space", () => {
    held = [edit()];
    renderTree(<PickingRows />);

    openPicker();

    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Platform", "Payments"]);
  });

  it("approves into the Space picked on the row", () => {
    held = [edit()];
    renderTree(<PickingRows />);

    openPicker();
    fireEvent.click(screen.getByRole("option", { name: "Payments" }));
    fireEvent.click(
      screen.getByRole("button", {
        name: "Approve version 2 of Release payments-service",
      }),
    );

    expect(approveMutate).toHaveBeenCalledWith(
      { howToId: "h1", version: 2, spaceId: "p2" },
      expect.anything(),
    );
  });

  it("sends no Space when the pick is the page's own", () => {
    held = [edit()];
    renderTree(<PickingRows />);

    openPicker();
    fireEvent.click(screen.getByRole("option", { name: "Platform" }));
    fireEvent.click(
      screen.getByRole("button", {
        name: "Approve version 2 of Release payments-service",
      }),
    );

    expect(approveMutate.mock.calls[0][0]).toEqual({
      howToId: "h1",
      version: 2,
    });
  });
});
