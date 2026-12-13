import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SessionRule } from "@/lib/api/session-rules";

import { MemoryRail } from "./memory-rail";
import { hasTraveled, markTraveled, travelKey } from "./memory-rail-model";
import type { AgentThread, ChatLine } from "./model";

const { served } = vi.hoisted(() => ({ served: { current: [] as unknown[] } }));

vi.mock("@/lib/api/session-rules", () => ({
  useSessionRules: () => ({
    data: { rules: served.current, truncated: false },
    isError: false,
    isPending: false,
  }),
}));
vi.mock("./switches", async (original) => ({
  ...(await original<typeof import("./switches")>()),
  useSwitchGroups: () => [],
}));

function rule(over: Partial<SessionRule>): SessionRule {
  return {
    atomId: "a",
    conventionId: "c1",
    text: "Never edit an applied migration",
    alwaysOn: false,
    timesSent: 1,
    firstSentAt: "2026-12-11T09:00:00.000Z",
    status: "unchecked",
    signals: [],
    checkedBy: null,
    guardKeys: [],
    agentSaid: null,
    ...over,
  };
}

const THREAD = {
  id: "codex-chat",
  vendor: "codex",
  cwd: "/Users/me/shop",
} as unknown as AgentThread;

function draw(lines: readonly ChatLine[] = []) {
  const client = new QueryClient();
  client.setQueryData(
    ["km", "threads"],
    [
      { id: "codex-chat", vendor: "codex" },
      { id: "claude-chat", vendor: "claude" },
    ],
  );
  const tree = (next: readonly ChatLine[]) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MemoryRail thread={THREAD} lines={next} vendor="codex" />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree(lines));
  return {
    rerender: (next: readonly ChatLine[]) => view.rerender(tree(next)),
    unmount: view.unmount,
  };
}

const STOP: ChatLine = {
  kind: "stopped",
  block: {
    at: "2026-12-11T09:20:00.000Z",
    outcome: "denied",
    mode: "block",
    via: "command",
    subject: "git push --force",
    ruleId: "g1",
    rule: "Never edit an applied migration",
    code: null,
    messageIndex: null,
  },
};

const LEARNED: ChatLine = {
  kind: "learned",
  learning: {
    id: "l1",
    shortId: null,
    text: "Use pnpm",
    kind: "CONVENTION",
    status: "staged",
    createdAt: "2026-12-11T09:30:00.000Z",
    sessionId: "codex-chat",
    said: null,
    recommendationId: null,
    rule: null,
    messageIndex: null,
  },
};

const FROM_CLAUDE = {
  learnedIn: { sessionId: "claude-chat", at: "2026-12-09T12:00:00.000Z" },
};

function openRail(): void {
  window.localStorage.setItem("harbor.rail.open", "1");
}

describe("the closed memory rail", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it("is one button that says what it is, and groups the rules instead of a mark each", () => {
    served.current = [
      rule({}),
      rule({ conventionId: "c2", atomId: "b", text: "Never force push" }),
      rule({
        conventionId: "c3",
        atomId: "c",
        text: "Use pnpm",
        ...FROM_CLAUDE,
      }),
    ];
    draw();
    const head = screen.getByRole("button", {
      name: "3 rules Codex got in this chat. Click to see them.",
    });
    expect(head).toHaveAttribute("aria-expanded", "false");
    expect(
      within(head).getByLabelText("1 learned in Claude Code chats"),
    ).toBeTruthy();
    expect(within(head).getByLabelText("2 project rules")).toBeTruthy();
    // No rule's words, and no mark per rule, while closed.
    expect(head).not.toHaveTextContent("Never force push");
    fireEvent.click(head);
    expect(
      screen.getByRole("list", { name: "Rules in this chat" }),
    ).toHaveTextContent("Never force push");
    expect(window.localStorage.getItem("harbor.rail.open")).toBe("1");
  });

  it("gives what happened here its own highlighted mark", () => {
    served.current = [
      rule({ guardKeys: ["g1"] }),
      rule({ conventionId: "c2", atomId: "b" }),
    ];
    const { rerender } = draw();
    act(() => rerender([STOP, LEARNED]));
    expect(screen.getByLabelText("1 rule stopped here")).toBeTruthy();
    expect(screen.getByLabelText("1 learned in this chat")).toBeTruthy();
    expect(screen.getByLabelText("1 project rule")).toBeTruthy();
  });

  it("opens with ], but not while a field has the cursor", () => {
    served.current = [rule({})];
    draw();
    const field = document.createElement("textarea");
    document.body.append(field);
    fireEvent.keyDown(field, { key: "]" });
    expect(window.localStorage.getItem("harbor.rail.open")).toBeNull();
    field.remove();
    fireEvent.keyDown(window, { key: "]" });
    expect(window.localStorage.getItem("harbor.rail.open")).toBe("1");
  });

  it("coaches once: the line goes on any click, and never comes back", () => {
    served.current = [rule({})];
    const first = draw();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Harbor gave Codex these rules. Press ] to see them.",
    );
    fireEvent.pointerDown(document.body);
    expect(window.localStorage.getItem("harbor.rail.coached")).toBe("1");
    first.unmount();
    draw();
    expect(screen.queryByText(/Harbor gave Codex these rules/)).toBeNull();
  });

  it("lets the coach line go by itself after about 8 seconds", () => {
    vi.useFakeTimers();
    try {
      served.current = [rule({})];
      draw();
      act(() => vi.advanceTimersByTime(9000));
      expect(window.localStorage.getItem("harbor.rail.coached")).toBe("1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts opening the rail as having seen the coach line", () => {
    served.current = [rule({})];
    draw();
    fireEvent.keyDown(window, { key: "]" });
    expect(window.localStorage.getItem("harbor.rail.coached")).toBe("1");
  });

  it("plays a rule's travel from another agent on its group, until seen once", () => {
    served.current = [rule(FROM_CLAUDE)];
    const travel = (): Element | null =>
      document.body.querySelector("[data-rail-travel]");
    const first = draw();
    // Playing: Claude Code's logo, a line to Codex's, and where it came from.
    expect(travel()).toHaveTextContent("From Claude Code, Dec 9");
    expect(travel()!.querySelectorAll("svg")).toHaveLength(2);
    expect(hasTraveled(travelKey("c1", "codex"))).toBe(false);
    first.unmount();
    markTraveled(travelKey("c1", "codex"));
    draw();
    expect(travel()).toBeNull();
    expect(
      screen.getByLabelText("1 learned in Claude Code chats"),
    ).toBeTruthy();
  });
});

describe("the open memory rail", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it("lists every rule, and opens the Memory view on the one clicked", () => {
    served.current = [rule({ status: "ok" })];
    openRail();
    const opened = vi.fn();
    window.addEventListener("harbor:open-memory", (event) =>
      opened((event as CustomEvent).detail),
    );
    draw();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Never edit an applied migration (Kept)",
      }),
    );
    expect(opened).toHaveBeenCalledWith({
      threadId: "codex-chat",
      conventionId: "c1",
    });
  });

  it("says a stop and a learning in each rule's state", () => {
    served.current = [rule({ guardKeys: ["g1"] })];
    openRail();
    const { rerender } = draw();
    act(() => rerender([STOP, LEARNED]));
    expect(
      screen.getByRole("button", {
        name: "Never edit an applied migration (Stopped)",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Use pnpm (Learned here)" }),
    ).toBeTruthy();
  });
});
