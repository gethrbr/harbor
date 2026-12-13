import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { HandoffRow } from "@/lib/api/handoffs";

import type { HandoffMark } from "./handoffs";
import { type AgentThread, chatLines, type ThreadMessage } from "./model";
import { ThreadView } from "./thread-view";

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));
vi.mock("@/lib/api/handoffs", () => ({
  useCancelHandoff: () => ({ mutate: vi.fn(), isPending: false }),
  useHandoffs: () => ({ data: [] }),
}));

const ID = "cm4x9k2p70000abcd1234efgh";
const at = (minute: number): string =>
  `2026-12-10T10:${String(minute).padStart(2, "0")}:00.000Z`;

const THREAD: AgentThread = {
  id: "s1",
  vendor: "claude",
  originUrl: "github.com/acme/shop",
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: at(5),
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const ROW: HandoffRow = {
  id: ID,
  goal: "Fix the checkout retry",
  note: "Goal: Fix the checkout retry",
  repo: "github.com/acme/shop",
  branch: "main",
  headSha: null,
  vendor: "claude",
  sessionId: "s1",
  createdAt: at(2),
  offerUntil: "2099-01-01T00:00:00Z",
  pickedAt: null,
  pickedVendor: null,
  cancelledAt: null,
  gitState: null,
  from: { id: "u1", name: "Roei" },
  to: null,
  pickedByMe: false,
};

function show(
  messages: ThreadMessage[],
  handoffs: HandoffMark[],
  actions?: React.ReactNode,
): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadView
        thread={THREAD}
        title="Checkout"
        lines={chatLines(messages, [])}
        note={null}
        live={null}
        composer={{ disabledReason: null, hint: null, send: vi.fn() }}
        handoffs={handoffs}
        actions={actions}
      />
    </QueryClientProvider>,
  );
}

describe("a handoff in the chat", () => {
  it("sits after the reply that wrote it, before the next message", () => {
    show(
      [
        { role: "user", text: "handoff", at: at(0) },
        { role: "agent", text: "Here is the note.", at: at(1) },
        { role: "user", text: "thanks", at: at(5) },
      ],
      [
        {
          role: "left",
          handoff: ROW,
          state: "open",
          at: at(2),
          otherId: null,
          otherVendor: null,
        },
      ],
      <button type="button">Hand off</button>,
    );
    const card = screen.getByText("Harbor handoff");
    const reply = screen.getByText("Here is the note.");
    const next = screen.getByText("thanks");
    expect(
      reply.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      card.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hand off" })).toBeTruthy();
  });

  it("shows a pick by id without the id", () => {
    show(
      [
        { role: "user", text: `handoff pick ${ID}`, at: at(0) },
        { role: "agent", text: "Picking up the checkout retry.", at: at(1) },
      ],
      [
        {
          role: "picked",
          handoff: { ...ROW, pickedAt: at(0), pickedVendor: "codex" },
          state: "picked",
          at: at(0),
          otherId: null,
          otherVendor: "claude",
        },
      ],
    );
    expect(screen.getByText("handoff pick")).toBeTruthy();
    expect(screen.queryByText(new RegExp(ID))).toBeNull();
    expect(screen.getByText("Picked up a handoff")).toBeTruthy();
  });
});
