import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { type AgentThread, chatLines, type ThreadMessage } from "./model";
import { ThreadView } from "./thread-view";

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));

const at = (minute: number): string =>
  `2026-12-10T10:${String(minute).padStart(2, "0")}:00.000Z`;

const THREAD: AgentThread = {
  id: "s1",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: at(5),
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

describe("a message sent while the agent worked, read back", () => {
  it("is your message at its time, with a quiet line saying when it went", () => {
    const messages: ThreadMessage[] = [
      { role: "user", text: "fix the cart", at: at(0) },
      { role: "agent", text: "Looking.", at: at(1) },
      { role: "user", text: "use the grid", at: at(2), steered: true },
      { role: "agent", text: "Switched to the grid.", at: at(3) },
    ];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={THREAD}
          title="Cart"
          lines={chatLines(messages, [])}
          note={null}
          live={null}
          composer={{ disabledReason: null, hint: null, send: vi.fn() }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("use the grid")).toBeInTheDocument();
    expect(screen.getAllByText("Sent while working")).toHaveLength(1);
  });
});
