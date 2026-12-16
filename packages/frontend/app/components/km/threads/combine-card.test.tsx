// The combined chat's first row, read back from the chat and live while the
// first answer streams: the same card in both, so nothing jumps when it ends.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type CombineChat, combinePreface, combineWords } from "./combine";
import type { AgentThread, ThreadDetail, ThreadMessage } from "./model";
import { LiveAnswer, ThreadView } from "./thread-view";
import type { LiveRun } from "./use-thread-run";

afterEach(() => window.localStorage.clear());

const msg = (role: "user" | "agent", text: string): ThreadMessage => ({
  role,
  text,
  at: null,
});

function detail(messages: ThreadMessage[]): ThreadDetail {
  return {
    id: "x",
    vendor: "claude",
    source: "transcript",
    messages,
    events: [],
    truncated: false,
    edited: ["src/cart.ts"],
  };
}

const CHATS: CombineChat[] = [
  {
    id: "claude-1",
    title: "Fix the cart total",
    vendor: "claude",
    cwd: "/Users/me/shop",
    branch: "fix/cart",
    detail: detail([msg("user", "fix the cart"), msg("agent", "Fixed.")]),
  },
  {
    id: "codex-1",
    title: "Add tax",
    vendor: "codex",
    cwd: "/Users/me/shop",
    branch: "feat/tax",
    detail: detail([msg("user", "add tax"), msg("agent", "Added.")]),
  },
];

const COMBINED: AgentThread = {
  id: "codex-2",
  vendor: "codex",
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: "2026-12-16T09:00:00Z",
  prompts: [],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const WORDS = combineWords(2);
const SENT = `${combinePreface(CHATS).preface}\n\n${WORDS}`;

function wrap(node: React.ReactNode): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function expectCard(): void {
  const card = screen.getByRole("region", { name: "Combined 2 chats" });
  expect(card).toHaveTextContent("Combined 2 chats into Codex");
  expect(
    screen.getByRole("button", { name: /Fix the cart total/ }),
  ).toHaveTextContent("fix/cart");
  expect(screen.getByRole("button", { name: /Add tax/ })).toHaveTextContent(
    "feat/tax",
  );
  expect(card).toHaveTextContent("changes nothing until you say so");
  // The carried text stays folded until asked for.
  expect(screen.queryByText(/carried_chat/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText("What Harbor sent")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "See what was sent" }));
  expect(screen.getByLabelText("What Harbor sent")).toHaveTextContent(
    "fix the cart",
  );
}

describe("CombineCard", () => {
  it("shows in the chat, over the person's words only", () => {
    wrap(
      <ThreadView
        thread={COMBINED}
        title="Combined: Fix the cart total + Add tax"
        lines={[
          {
            kind: "message",
            message: { ...msg("user", SENT), vendor: "codex" },
          },
          { kind: "message", message: msg("agent", "One summary.") },
        ]}
        note={null}
        live={null}
        composer={{
          disabledReason: null,
          hint: null,
          send: vi.fn().mockResolvedValue(true),
        }}
      />,
    );
    expectCard();
    expect(screen.getAllByText(WORDS)).toHaveLength(1);
  });

  it("shows the same card while the first answer streams", () => {
    const run: LiveRun = {
      prompt: WORDS,
      sentText: SENT,
      sentAt: "2026-12-16T09:00:00.000Z",
      parts: [],
      running: true,
      error: null,
    };
    wrap(<LiveAnswer run={run} agent="Codex" />);
    expectCard();
  });

  it("is absent on a plain message", () => {
    const run: LiveRun = {
      prompt: "hi",
      sentAt: "2026-12-16T09:00:00.000Z",
      parts: [],
      running: true,
      error: null,
    };
    wrap(<LiveAnswer run={run} agent="Codex" />);
    expect(screen.queryByRole("region", { name: /Combined/ })).toBeNull();
  });
});
