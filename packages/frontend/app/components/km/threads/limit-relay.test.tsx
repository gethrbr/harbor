// The limit relay: the pure parts (limit-relay.ts), the relay prefs
// (chat-prefs.ts), the switch made in code (use-agent-switch.ts `relayTo`),
// the meter, the cards and the Settings section.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RelaySettings,
  moved,
} from "@/routes/app/settings/_components/relay-settings";

import {
  DEFAULT_CHAT_PREFS,
  readChatPrefs,
  relayOrderOf,
  writeChatPrefs,
} from "./chat-prefs";
import { LimitMeter } from "./limit-meter";
import {
  carriedRows,
  fullestLimit,
  isOut,
  limitHitLine,
  markWarned,
  relayChoice,
  relayFrom,
  relayWords,
  shortestFirst,
  shortLabel,
  shouldWarn,
} from "./limit-relay";
import { notePlan, resetPlans } from "./live-plan";
import type {
  AgentPlanUsage,
  AgentThread,
  PlanLimit,
  ThreadDetail,
} from "./model";
import {
  LimitWarningCard,
  NoRelayCard,
  RelayBackContext,
  RelayOfferCard,
  warningTitle,
} from "./relay-cards";
import { SwitchCard } from "./switch-card";
import {
  carriedSummary,
  resetSwitches,
  splitSwitched,
  switchPreface,
} from "./switches";
import { useAgentSwitch } from "./use-agent-switch";

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [{ id: "repo-shop", name: "shop" }] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));

const NOW = Date.parse("2026-12-15T13:00:00.000Z");
const IN_2H = "2026-12-15T15:00:00.000Z";
const IN_3D = "2026-12-18T09:00:00.000Z";

const limit = (
  label: string,
  usedPercent: number,
  resetsAt: string | null = IN_2H,
): PlanLimit => ({
  label,
  usedPercent,
  windowMinutes: null,
  resetsAt,
});

const plan = (vendor: string, limits: PlanLimit[]): AgentPlanUsage => ({
  vendor,
  billing: "subscription",
  limits,
  at: new Date(NOW).toISOString(),
});

const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

function catalogBridge(installed: readonly string[]): void {
  window.harbor = {
    agentCatalog: () =>
      Promise.resolve({
        agents: installed.map((vendor) => ({
          vendor,
          name: vendor,
          installed: true,
          version: null,
          models: [],
          defaultModel: null,
        })),
      }),
    agentPlan: () => Promise.resolve(null),
  } as unknown as typeof window.harbor;
}

function withProviders(node: React.ReactNode): React.ReactElement {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetPlans();
  // The fixtures' windows reset at fixed times: the date stays at NOW, or a run
  // after 15:00 UTC read them as reset already. Only Date: timers stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  window.localStorage.clear();
  resetSwitches();
  delete window.harbor;
  vi.useRealTimers();
});

describe("the meter's figures", () => {
  it("picks the fullest window, names each short and puts the shortest first", () => {
    const weekly = limit("Weekly limit", 41, IN_3D);
    const fiveHour = limit("5-hour limit", 82);
    expect(fullestLimit([weekly, fiveHour])).toBe(fiveHour);
    expect(fullestLimit([])).toBeNull();
    expect(shortLabel("5-hour limit")).toBe("5h");
    expect(shortLabel("Weekly limit")).toBe("Week");
    expect(shortLabel("30-day limit")).toBe("30d");
    expect(shortLabel("Daily limit")).toBe("Daily");
    expect(shortestFirst([weekly, fiveHour])).toEqual([fiveHour, weekly]);
  });

  it("knows an agent is out only while its full window has not reset", () => {
    expect(isOut([limit("5-hour limit", 100)], NOW)).toBe(true);
    expect(
      isOut([limit("5-hour limit", 100, "2026-12-15T12:00:00.000Z")], NOW),
    ).toBe(false);
    expect(isOut([limit("5-hour limit", 99)], NOW)).toBe(false);
    expect(isOut(undefined, NOW)).toBe(false);
  });
});

describe("relayChoice", () => {
  const order = ["codex", "claude", "gemini", "cursor"];

  it("takes the first installed agent in the order that is not the one out", () => {
    expect(
      relayChoice({
        limited: "claude",
        order,
        installed: ["claude", "codex", "gemini"],
        readings: new Map(),
        now: NOW,
      }),
    ).toBe("codex");
  });

  it("skips one not installed, and one known to be out itself", () => {
    const readings = new Map([["codex", [limit("5-hour limit", 100)]]]);
    expect(
      relayChoice({
        limited: "claude",
        order,
        installed: ["claude", "codex", "gemini"],
        readings,
        now: NOW,
      }),
    ).toBe("gemini");
    expect(
      relayChoice({
        limited: "claude",
        order,
        installed: ["claude", "cursor"],
        readings,
        now: NOW,
      }),
    ).toBe("cursor");
  });

  it("is null when no other agent can take it", () => {
    expect(
      relayChoice({
        limited: "claude",
        order,
        installed: ["claude"],
        readings: new Map(),
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe("the relay's words", () => {
  it("reads back the agent and its window", () => {
    const words = relayWords({ vendor: "claude", label: "5-hour limit" });
    expect(words).toBe(
      "Continue where you stopped. You were taking over from Claude Code, which hit its 5-hour limit.",
    );
    expect(relayFrom(words)).toEqual({
      vendor: "claude",
      window: "5-hour limit",
      early: false,
    });
    expect(relayWords({ vendor: "codex" })).toBe(
      "Continue where you stopped. You were taking over from Codex, which hit its usage limit.",
    );
    expect(
      relayFrom(relayWords({ vendor: "claude", label: "Weekly limit" }, true)),
    ).toEqual({
      vendor: "claude",
      window: "weekly limit",
      early: true,
    });
    expect(relayFrom("Continue where you stopped.")).toBeNull();
    expect(relayFrom("fix the cart")).toBeNull();
  });

  it("says when the limit was hit over the card", () => {
    const from = { vendor: "claude", window: "5-hour limit", early: false };
    const at = "2026-12-15T13:02:00.000Z";
    expect(limitHitLine(from, at)).toBe(
      `${clock(at)} · Claude Code hit its 5-hour limit`,
    );
    expect(limitHitLine(from, null)).toBe("Claude Code hit its 5-hour limit");
    expect(limitHitLine({ ...from, early: true }, null)).toBe(
      "Claude Code was close to its 5-hour limit",
    );
  });
});

describe("the warning, once per chat", () => {
  it("warns from 90%, once per chat and window, and again for a new window", () => {
    const close = limit("5-hour limit", 91);
    expect(shouldWarn("chat-1", limit("5-hour limit", 89))).toBe(false);
    expect(shouldWarn("chat-1", limit("5-hour limit", 100))).toBe(false);
    expect(shouldWarn("chat-1", null)).toBe(false);
    expect(shouldWarn("chat-1", close)).toBe(true);
    markWarned("chat-1", close);
    expect(shouldWarn("chat-1", { ...close, usedPercent: 95 })).toBe(false);
    expect(shouldWarn("chat-2", close)).toBe(true);
    expect(shouldWarn("chat-1", { ...close, resetsAt: IN_3D })).toBe(true);
  });

  it("keeps working when what is stored is broken", () => {
    window.localStorage.setItem("harbor.threads.limit-warned", "not json");
    expect(shouldWarn("chat-1", limit("5-hour limit", 92))).toBe(true);
  });
});

describe("the relay prefs", () => {
  it("ask first and the app's order by default", () => {
    expect(readChatPrefs().relayMode).toBe("ask");
    expect(readChatPrefs().relayOrder).toEqual([
      "claude",
      "codex",
      "cursor",
      "copilot",
      "gemini",
      "opencode",
      "antigravity",
    ]);
    expect(DEFAULT_CHAT_PREFS.relayMode).toBe("ask");
  });

  it("keeps a saved order, drops unknown and repeated agents, adds missing ones", () => {
    expect(relayOrderOf(["gemini", "codex", "gemini", "nope", 4])).toEqual([
      "gemini",
      "codex",
      "claude",
      "cursor",
      "copilot",
      "opencode",
      "antigravity",
    ]);
    writeChatPrefs({ relayOrder: ["codex", "claude"], relayMode: "auto" });
    expect(readChatPrefs().relayOrder.slice(0, 2)).toEqual(["codex", "claude"]);
    expect(readChatPrefs().relayMode).toBe("auto");
  });

  it("falls back on a hand-edited mode", () => {
    window.localStorage.setItem(
      "harbor.threads.prefs",
      JSON.stringify({ relayMode: "sometimes", relayOrder: "codex" }),
    );
    expect(readChatPrefs().relayMode).toBe("ask");
    expect(readChatPrefs().relayOrder).toEqual(DEFAULT_CHAT_PREFS.relayOrder);
  });
});

describe("relayTo", () => {
  const open: AgentThread = {
    id: "claude-1",
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "main",
    cwd: "/Users/me/shop",
    at: "2026-12-10T11:00:00.000Z",
    prompts: [],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
  };
  const chat: ThreadDetail = {
    id: "claude-1",
    vendor: "claude",
    source: "transcript",
    messages: [
      {
        role: "user",
        text: "fix the receipt copy",
        at: "2026-12-15T12:00:00.000Z",
      },
      {
        role: "agent",
        text: "Editing receipt.tsx.",
        at: "2026-12-15T12:01:00.000Z",
      },
    ],
    events: [],
    truncated: false,
    learned: [],
    blocked: [],
    edited: [],
  };

  it("carries the chat and sends to the new agent in the same tick", async () => {
    const { result } = renderHook(
      () =>
        useAgentSwitch({
          groups: [],
          threads: [open],
          open,
          openDetail: chat,
          read: () => Promise.resolve(chat),
          queryKey: ["t"],
          enabled: false,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
    const send = vi.fn().mockResolvedValue(true);
    const text = relayWords({ vendor: "claude", label: "5-hour limit" });
    let sent = false;
    await act(async () => {
      sent = await result.current.relayTo({
        send,
        vendor: "codex",
        model: null,
        effort: null,
        mode: "edits",
        text,
      });
    });
    expect(sent).toBe(true);
    const [words, images, options] = send.mock.calls[0] as [
      string,
      unknown[],
      {
        preface: string;
        mode: string;
        to: { target: { vendor: string; newChat: boolean; cwd: string } };
      },
    ];
    expect(words).toBe(text);
    expect(images).toEqual([]);
    expect(options.mode).toBe("edits");
    expect(options.to.target).toMatchObject({
      vendor: "codex",
      newChat: true,
      cwd: "/Users/me/shop",
    });
    expect(options.preface).toContain("Me: fix the receipt copy");
    // The box now shows the new agent.
    expect(result.current.pending).toMatchObject({ vendor: "codex" });
    expect(
      relayFrom(splitSwitched(`${options.preface}\n\n${text}`)?.rest ?? ""),
    ).toMatchObject({ vendor: "claude" });
  });

  it("drops the switch when the send was not taken, and refuses the chat's own agent", async () => {
    const { result } = renderHook(
      () =>
        useAgentSwitch({
          groups: [],
          threads: [open],
          open,
          openDetail: chat,
          read: () => Promise.resolve(chat),
          queryKey: ["t"],
          enabled: false,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
    const send = vi.fn().mockResolvedValue(false);
    let sent = true;
    await act(async () => {
      sent = await result.current.relayTo({
        send,
        vendor: "codex",
        model: null,
        effort: null,
        text: "go",
      });
    });
    expect(sent).toBe(false);
    expect(result.current.pending).toBeNull();
    await act(async () => {
      sent = await result.current.relayTo({
        send,
        vendor: "claude",
        model: null,
        effort: null,
        text: "go",
      });
    });
    expect(sent).toBe(false);
  });
});

describe("the meter", () => {
  it("shows nothing with no reading", () => {
    const { container } = render(
      withProviders(
        <LimitMeter
          vendor="claude"
          limits={[]}
          installed={["claude"]}
          onChangeOrder={() => undefined}
        />,
      ),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows every window short, and every agent and the order on a click", async () => {
    catalogBridge(["claude", "codex", "gemini"]);
    notePlan(plan("gemini", [limit("Daily limit", 4)]));
    writeChatPrefs({ relayOrder: ["codex", "gemini", "claude"] });
    const onChangeOrder = vi.fn();
    render(
      withProviders(
        <LimitMeter
          vendor="claude"
          limits={[limit("Weekly limit", 41, IN_3D), limit("5-hour limit", 82)]}
          installed={["claude", "codex", "gemini"]}
          onChangeOrder={onChangeOrder}
        />,
      ),
    );
    const button = screen.getByRole("button", {
      name: /82% of its 5-hour limit, 41% of its weekly limit used/,
    });
    // Shortest window first, both on the button.
    expect(button).toHaveTextContent("5h82%·Week41%");
    fireEvent.click(button);
    expect(await screen.findByText("Usage")).toBeInTheDocument();
    // Every window of the open agent, and each other agent's, with its reset.
    // One line per window: short name, bar, percent, reset.
    const popover = screen.getByRole("list", { name: "Usage limits" });
    expect(within(popover).getByText("82%")).toBeInTheDocument();
    expect(within(popover).getByText("41%")).toBeInTheDocument();
    expect(within(popover).getByText("Fri")).toBeInTheDocument();
    expect(within(popover).getByText("4%")).toBeInTheDocument();
    expect(within(popover).getAllByText(clock(IN_2H))).toHaveLength(2);
    // Only readings: no line for an agent without one, and no relay sentence.
    expect(screen.queryByText(/No usage seen yet/)).not.toBeInTheDocument();
    expect(screen.queryByText(/runs out/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Accounts and order" }));
    expect(onChangeOrder).toHaveBeenCalledOnce();
  });
});

describe("the cards", () => {
  it("warns at 90% with the next agent, Keep going and Move it now", () => {
    const close = limit("5-hour limit", 90);
    expect(warningTitle("claude", close)).toBe(
      `Claude Code has about 10% left until ${clock(IN_2H)}`,
    );
    expect(warningTitle("claude", limit("5-hour limit", 90, null))).toBe(
      "Claude Code has about 10% left",
    );
    const onKeep = vi.fn();
    const onMove = vi.fn();
    render(
      <LimitWarningCard
        vendor="claude"
        limit={close}
        next="codex"
        onKeep={onKeep}
        onMove={onMove}
      />,
    );
    expect(
      screen.getByText(
        "If it runs out mid-step, Codex picks this chat up where it stopped.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep going" }));
    fireEvent.click(screen.getByRole("button", { name: "Move it now" }));
    expect(onKeep).toHaveBeenCalledOnce();
    expect(onMove).toHaveBeenCalledOnce();
  });

  it("with no next agent, the warning has no Move it now", () => {
    render(
      <LimitWarningCard
        vendor="claude"
        limit={limit("5-hour limit", 93)}
        next={null}
        onKeep={() => undefined}
        onMove={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: "Move it now" })).toBeNull();
  });

  it("offers the move as one click when asked first", () => {
    const onContinue = vi.fn();
    render(
      <RelayOfferCard
        limit={{ vendor: "claude", label: "5-hour limit", resetsAt: IN_2H }}
        next="codex"
        onContinue={onContinue}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Claude Code hit its 5-hour limit" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(`It resets at ${clock(IN_2H)}`)),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue in Codex" }));
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it("says what happened and the way out when no agent can take it", () => {
    const onSettings = vi.fn();
    render(<NoRelayCard limit={{ vendor: "codex" }} onSettings={onSettings} />);
    expect(
      screen.getByRole("heading", { name: "Codex hit its usage limit" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Send again once it resets to carry on here, or install another agent/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change order" }));
    expect(onSettings).toHaveBeenCalledOnce();
  });

  it("where the chat moved: the line, who took over, what was carried, and the way back", () => {
    notePlan(plan("claude", [limit("5-hour limit", 100)]));
    const carried = switchPreface({
      messages: [
        { role: "user", text: "fix packages/frontend/receipt.tsx", at: null },
        {
          role: "agent",
          text: "Editing receipt.tsx and receipt.test.tsx.",
          at: null,
          vendor: "claude",
        },
      ],
      from: "claude",
      learned: ["No em dashes in UI copy."],
      folder: [],
      textLength: 0,
    });
    const text = `${carried.preface}\n\n${relayWords({ vendor: "claude", label: "5-hour limit" })}`;
    const switched = splitSwitched(text);
    const summary = carriedSummary(text);
    if (!switched || !summary) throw new Error("not a switch");
    expect(carriedRows(switched, summary)).toEqual([
      { label: "The chat", value: "all 2 messages" },
      { label: "Rules carried", value: "1" },
      { label: "Files named", value: "receipt.tsx, receipt.test.tsx" },
    ]);
    const back = vi.fn();
    const at = "2026-12-15T13:02:00.000Z";
    render(
      <RelayBackContext.Provider value={{ current: "codex", back }}>
        <SwitchCard text={text} agent="Codex" vendor="codex" at={at} />
      </RelayBackContext.Provider>,
    );
    expect(
      screen.getByText(`${clock(at)} · Claude Code hit its 5-hour limit`),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Codex took over, mid-step" }),
    ).toBeInTheDocument();
    expect(screen.getByText("all 2 messages")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "See what was sent" }));
    expect(screen.getByLabelText("What Harbor sent")).toHaveTextContent(
      "Harbor moved this chat to you from Claude Code",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: `Back to Claude Code at ${clock(IN_2H)}`,
      }),
    );
    expect(back).toHaveBeenCalledWith("claude");
  });

  it("has no way back once the chat is on that agent again, and an ordinary switch keeps its line", () => {
    const carried = switchPreface({
      messages: [],
      from: "claude",
      learned: [],
      folder: [],
      textLength: 0,
    });
    const relay = `${carried.preface}\n\n${relayWords({ vendor: "claude" })}`;
    const { unmount } = render(
      <RelayBackContext.Provider
        value={{ current: "claude", back: () => undefined }}
      >
        <SwitchCard text={relay} agent="Codex" />
      </RelayBackContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: /Back to/ })).toBeNull();
    unmount();
    render(
      <SwitchCard text={`${carried.preface}\n\nadd a test`} agent="Codex" />,
    );
    expect(screen.getByText(/carried over to Codex/)).toBeInTheDocument();
    expect(screen.queryByText(/took over/)).toBeNull();
  });
});

describe("Settings, When an agent runs out", () => {
  it("moves an agent one place", () => {
    expect(moved(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moved(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });

  it("reorders with the arrows and keeps it", () => {
    render(withProviders(<RelaySettings />));
    expect(screen.getByText("When an agent runs out")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Move Claude Code up" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Move Codex up" }));
    expect(readChatPrefs().relayOrder.slice(0, 2)).toEqual(["codex", "claude"]);
    expect(screen.getByText("1. Codex")).toBeInTheDocument();
  });
});
