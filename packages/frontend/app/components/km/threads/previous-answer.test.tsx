import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { type AgentThread, chatLines, type ThreadMessage } from "./model";
import { ThreadView } from "./thread-view";
import type { LiveRun } from "./use-thread-run";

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

/** The queued message now running, with the answer that ended just before it. */
const LIVE: LiveRun = {
  prompt: "now the tests",
  sentAt: at(3),
  parts: [],
  running: true,
  error: null,
  previous: {
    prompt: "fix the cart",
    sentAt: at(0),
    parts: [{ kind: "text", text: "Fixed the cart." }],
    running: false,
    error: null,
  },
};

/** How often `words` show on the page (a live answer draws each word apart). */
function times(words: string): number {
  return (document.body.textContent ?? "").split(words).length - 1;
}

function show(messages: ThreadMessage[]): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadView
        thread={THREAD}
        title="Cart"
        lines={chatLines(messages, [])}
        note={null}
        live={LIVE}
        composer={{ disabledReason: null, hint: null, send: vi.fn() }}
      />
    </QueryClientProvider>,
  );
}

describe("the answer before a queued message", () => {
  it("stays on the page while the chat as read does not hold it yet", () => {
    // Read while it worked: your message, no reply yet.
    show([{ role: "user", text: "fix the cart", at: at(0) }]);
    expect(times("Fixed the cart.")).toBe(1);
    expect(times("fix the cart")).toBe(1);
    expect(times("now the tests")).toBe(1);
  });

  it("shows once, from the chat as read, when the read holds it", () => {
    show([
      { role: "user", text: "fix the cart", at: at(0) },
      { role: "agent", text: "Fixed the cart.", at: at(1) },
    ]);
    expect(times("Fixed the cart.")).toBe(1);
    expect(times("fix the cart")).toBe(1);
  });
});
