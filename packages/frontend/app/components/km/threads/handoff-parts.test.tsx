import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HandoffRow } from "@/lib/api/handoffs";

const cancel = vi.fn();
vi.mock("@/lib/api/handoffs", () => ({
  useCancelHandoff: () => ({ mutate: cancel, isPending: false }),
  useHandoffs: () => ({ data: [] }),
}));

import {
  ChatHandoff,
  HandoffRows,
  HandOffButton,
  WaitingHandoffs,
} from "./handoff-parts";
import type { HandoffMark } from "./handoffs";
import { OPEN_THREAD_EVENT } from "./run-notice";

const ID = "cm4x9k2p70000abcd1234efgh";

function row(over: Partial<HandoffRow> = {}): HandoffRow {
  return {
    id: ID,
    goal: "Fix the checkout retry",
    note: "Goal: Fix the checkout retry",
    repo: "github.com/acme/shop",
    branch: "main",
    headSha: null,
    vendor: "claude",
    sessionId: "claude-1",
    createdAt: "2026-12-11T10:00:00Z",
    offerUntil: "2026-12-14T10:00:00Z",
    pickedAt: null,
    pickedVendor: null,
    cancelledAt: null,
    gitState: null,
    from: { id: "u1", name: "Roei" },
    to: null,
    pickedByMe: false,
    ...over,
  };
}

function mark(over: Partial<HandoffMark> = {}): HandoffMark {
  return {
    role: "left",
    handoff: row(),
    state: "open",
    at: "2026-12-11T10:00:00Z",
    otherId: null,
    otherVendor: null,
    ...over,
  };
}

function wrap(node: React.ReactNode): React.ReactElement {
  return (
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
  );
}

let opened: string[] = [];
const onOpen = (event: Event): void => {
  opened.push((event as CustomEvent<string>).detail);
};

beforeEach(() => {
  opened = [];
  window.addEventListener(OPEN_THREAD_EVENT, onOpen);
});

afterEach(() => {
  window.removeEventListener(OPEN_THREAD_EVENT, onOpen);
  cleanup();
  cancel.mockReset();
  delete (window as { harbor?: unknown }).harbor;
});

describe("ChatHandoff", () => {
  it("shows an open one this chat left, with Withdraw", async () => {
    render(wrap(<ChatHandoff mark={mark()} />));
    expect(screen.getByText("Harbor handoff")).toBeTruthy();
    expect(screen.getByText("Open")).toBeTruthy();
    expect(screen.getByText("Fix the checkout retry")).toBeTruthy();
    expect(
      screen.getByText(
        "Waiting for your next chat in shop. Any agent can pick it up.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    expect(cancel).toHaveBeenCalledWith(ID);
  });

  it("links the chat that picked it up, with no Withdraw", async () => {
    render(
      wrap(
        <ChatHandoff
          mark={mark({
            state: "picked",
            otherId: "codex-1",
            otherVendor: "codex",
          })}
        />,
      ),
    );
    expect(screen.queryByRole("button", { name: "Withdraw" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Codex's chat" }));
    expect(opened).toEqual(["codex-1"]);
  });

  it("says a withdrawn one is over", () => {
    render(wrap(<ChatHandoff mark={mark({ state: "withdrawn" })} />));
    expect(
      screen.getByText("Withdrawn. No chat will pick it up."),
    ).toBeTruthy();
  });

  it("in the chat that picked it up, links the chat that left it", async () => {
    render(
      wrap(
        <ChatHandoff
          mark={mark({
            role: "picked",
            state: "picked",
            otherId: "claude-1",
            otherVendor: "claude",
          })}
        />,
      ),
    );
    expect(screen.getByText("Picked up a handoff")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Claude Code's chat" }));
    expect(opened).toEqual(["claude-1"]);
  });
});

describe("HandOffButton", () => {
  it("offers the installed agents and hands off to the one picked", async () => {
    window.harbor = {
      agentCatalog: async () => ({
        agents: [
          {
            vendor: "claude",
            name: "Claude Code",
            installed: true,
            version: null,
            models: [],
            defaultModel: null,
          },
          {
            vendor: "codex",
            name: "Codex",
            installed: true,
            version: null,
            models: [],
            defaultModel: null,
          },
          {
            vendor: "cursor",
            name: "Cursor",
            installed: false,
            version: null,
            models: [],
            defaultModel: null,
          },
        ],
      }),
    } as unknown as typeof window.harbor;
    const onHandOff = vi.fn();
    render(
      wrap(
        <HandOffButton
          disabledReason={null}
          busy={false}
          onHandOff={onHandOff}
        />,
      ),
    );
    const button = await screen.findByRole("button", { name: /Hand off/ });
    await vi.waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    // Radix opens a DropdownMenu on pointerdown, not click.
    fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
    expect(await screen.findByText("Codex")).toBeTruthy();
    expect(screen.queryByText("Cursor")).toBeNull();
    fireEvent.click(screen.getByText("Codex"));
    expect(onHandOff).toHaveBeenCalledWith("codex");
  });

  it("is off with the reason when the chat cannot be written to", () => {
    render(
      wrap(
        <HandOffButton
          disabledReason="Harbor does not know which folder this chat ran in."
          busy={false}
          onHandOff={vi.fn()}
        />,
      ),
    );
    const button = screen.getByRole("button", { name: /Hand off/ });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.getAttribute("title")).toBe(
      "Harbor does not know which folder this chat ran in.",
    );
  });
});

describe("WaitingHandoffs", () => {
  it("lists what waits here, each with Pick up", async () => {
    const onPickUp = vi.fn();
    render(
      <WaitingHandoffs
        rows={[row()]}
        agent="Codex"
        disabled={false}
        onPickUp={onPickUp}
        now={new Date("2026-12-11T12:00:00Z")}
      />,
    );
    expect(screen.getByText("Waiting to be picked up")).toBeTruthy();
    expect(screen.getByText("from Claude Code, 2h ago")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pick up" }));
    expect(onPickUp).toHaveBeenCalledWith(expect.objectContaining({ id: ID }));
  });

  it("draws nothing when nothing waits", () => {
    const { container } = render(
      <WaitingHandoffs
        rows={[]}
        agent="Codex"
        disabled={false}
        onPickUp={vi.fn()}
      />,
    );
    expect(container.innerHTML).toBe("");
  });
});

describe("HandoffRows", () => {
  it("says where the work went and where it came from, as links", async () => {
    render(
      <ul>
        <HandoffRows
          marks={[
            mark({ state: "picked", otherId: "codex-1", otherVendor: "codex" }),
            mark({
              role: "picked",
              state: "picked",
              otherId: "claude-0",
              otherVendor: "claude",
            }),
          ]}
        />
      </ul>,
    );
    expect(screen.getByText("Handed off to")).toBeTruthy();
    expect(screen.getByText("Picked up from")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(opened).toEqual(["codex-1", "claude-0"]);
  });
});
