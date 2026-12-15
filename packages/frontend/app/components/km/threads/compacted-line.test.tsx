import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { keptRows } from "./compaction-kept-card";
import {
  type AgentThread,
  chatLines,
  type ThreadEvent,
  type ThreadMessage,
} from "./model";
import { ThreadView } from "./thread-view";

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));

const at = (minute: number): string =>
  `2026-12-10T10:${String(minute).padStart(2, "0")}:00.000Z`;

const MESSAGES: ThreadMessage[] = [
  { role: "user", text: "fix the cart", at: at(0) },
  { role: "agent", text: "Fixed.", at: at(1) },
  { role: "user", text: "now the tests", at: at(5) },
];

const COMPACTED: ThreadEvent = {
  kind: "compacted",
  at: at(2),
  command: "/compact keep the API notes",
  said: "Compacted",
};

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

describe("a compaction kept in the chat", () => {
  it("sits where it happened, and two in a row stay two lines", () => {
    const again: ThreadEvent = {
      kind: "compacted",
      at: at(3),
      command: null,
      said: "",
    };
    const lines = chatLines(MESSAGES, [COMPACTED, again]);
    expect(
      lines.map((line) =>
        line.kind === "message" ? line.message.text : line.kind,
      ),
    ).toEqual(["fix the cart", "Fixed.", "event", "event", "now the tests"]);
    expect(lines.filter((line) => line.kind === "event")).toEqual([
      { kind: "event", event: COMPACTED, count: 1 },
      { kind: "event", event: again, count: 1 },
    ]);
  });

  it("reads as the quiet line /compact showed while it ran, after a reload too", () => {
    const auto: ThreadEvent = {
      kind: "compacted",
      at: at(3),
      command: null,
      said: "",
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={THREAD}
          title="Cart"
          lines={chatLines(MESSAGES, [COMPACTED, auto])}
          note={null}
          live={null}
          composer={{ disabledReason: null, hint: null, send: vi.fn() }}
        />
      </QueryClientProvider>,
    );
    const [typed, own] = screen.getAllByRole("status");
    expect(typed).toHaveTextContent(
      "Compacted the chat/compact keep the API notesCompacted",
    );
    // The agent compacting on its own: the words, no command.
    expect(own).toHaveTextContent(/^Compacted the chat$/);
    expect(own?.querySelector("code")).toBeNull();
  });

  it("carries the card of what Harbor kept, when the chat held any of it", () => {
    const kept: ThreadEvent = {
      ...COMPACTED,
      kept: {
        plan: [
          { text: "Sign the build", done: true },
          { text: "Notarize it", done: false },
        ],
        files: 14,
        asks: 38,
      },
    };
    const empty: ThreadEvent = {
      ...COMPACTED,
      at: at(3),
      kept: { plan: null, files: 0, asks: 0 },
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={THREAD}
          title="Cart"
          lines={chatLines(MESSAGES, [kept, empty])}
          note={null}
          live={null}
          composer={{ disabledReason: null, hint: null, send: vi.fn() }}
        />
      </QueryClientProvider>,
    );
    const cards = screen.getAllByRole("region", { name: "What Harbor kept" });
    // The compaction with nothing kept stays the quiet line alone.
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveTextContent("Harbor kept what compaction drops");
    expect(cards[0]).toHaveTextContent(
      "Sent back to Claude Code with the next message.",
    );
    expect(cards[0]).toHaveTextContent(
      "The plan1 of 2 done; next: Notarize it",
    );
    expect(cards[0]).toHaveTextContent("Files14 changed");
    expect(cards[0]).toHaveTextContent(
      "Your asksthe last 10 of 38, word for word",
    );
    expect(screen.getAllByText("Compacted the chat")).toHaveLength(2);
  });
});

describe("keptRows", () => {
  it("says each thing kept in plain words, and nothing for what was not", () => {
    expect(keptRows(undefined)).toEqual([]);
    expect(keptRows({ plan: null, files: 0, asks: 0 })).toEqual([]);
    expect(
      keptRows({ plan: [{ text: "Ship", done: true }], files: 1, asks: 3 }),
    ).toEqual([
      { label: "The plan", value: "all 1 done" },
      { label: "Files", value: "1 changed" },
      { label: "Your asks", value: "all 3, word for word" },
    ]);
    expect(keptRows({ plan: null, files: 0, asks: 1 })).toEqual([
      { label: "Your asks", value: "1, word for word" },
    ]);
  });
});
