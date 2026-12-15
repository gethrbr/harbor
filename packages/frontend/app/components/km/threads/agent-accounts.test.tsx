// More than one account per agent, on the page: the chat's account and the
// send field (agent-accounts.ts), the relay's other-account choice and words
// (limit-relay.ts), the account picker, the one Limits view, the cards, and the
// relay hook trying the same agent's other account before another agent.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountPicker } from "./account-picker";
import {
  accountForSend,
  accountsOf,
  chatAccount,
  fromPlanKey,
  moveChatAccount,
  planKey,
  resetAccounts,
  setAccountsForTest,
  setChatAccount,
} from "./agent-accounts";
import { writeChatPrefs } from "./chat-prefs";
import {
  accountMoveFrom,
  accountMoveLine,
  accountRelayChoice,
  accountRelayWords,
  relayFrom,
} from "./limit-relay";
import { LimitsView } from "./limits-view";
import { notePlan, resetPlans } from "./live-plan";
import type { AgentAccount, PlanLimit } from "./model";
import { NewChatView } from "./new-chat";
import { AccountMoveEvent, AccountOfferCard } from "./relay-cards";
import { resetTerminalState, takeTypedCommand } from "./terminal-model";
import {
  type LimitRelayInput,
  resetLimitRelay,
  useLimitRelay,
} from "./use-limit-relay";
import type { LiveRun } from "./use-thread-run";

const SOON = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

const claude = (id: string, name: string): AgentAccount => ({
  vendor: "claude",
  id,
  name,
  isDefault: id === "default",
});
const TWO = [claude("default", "Default"), claude("work", "Work")];

const window5h = (usedPercent: number): PlanLimit => ({
  label: "5-hour limit",
  usedPercent,
  windowMinutes: 300,
  resetsAt: SOON,
});

const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

interface Bridge {
  agentSignIn: ReturnType<typeof vi.fn>;
  addAgentAccount: ReturnType<typeof vi.fn>;
}

function bridge(
  installed: readonly string[],
  accounts: readonly AgentAccount[] = TWO,
): Bridge {
  const calls: Bridge = {
    agentSignIn: vi.fn().mockResolvedValue({
      ok: true,
      command: "CLAUDE_CONFIG_DIR='/tmp/x/work' claude auth login",
    }),
    addAgentAccount: vi.fn().mockResolvedValue({
      ok: true,
      account: claude("personal", "Personal"),
      signIn: "CLAUDE_CONFIG_DIR='/tmp/x/personal' claude auth login",
    }),
  };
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
    agentAccounts: () => Promise.resolve({ accounts }),
    ...calls,
  } as unknown as typeof window.harbor;
  return calls;
}

function wrapper({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetPlans();
  resetAccounts();
  resetLimitRelay();
  resetTerminalState();
});

afterEach(() => {
  delete window.harbor;
  window.localStorage.clear();
});

describe("a chat's account", () => {
  it("keys readings by agent, and by account for an added one", () => {
    expect(planKey("claude")).toBe("claude");
    expect(planKey("claude", "default")).toBe("claude");
    expect(planKey("claude", "work")).toBe("claude:work");
    expect(fromPlanKey("claude:work")).toEqual({
      vendor: "claude",
      account: "work",
    });
    expect(fromPlanKey("codex")).toEqual({
      vendor: "codex",
      account: "default",
    });
  });

  it("has the default account even when the app keeps none", () => {
    expect(accountsOf("claude", [])).toEqual([claude("default", "Default")]);
    expect(accountsOf("claude", TWO)).toEqual(TWO);
  });

  it("keeps the pick per chat, sends it, and falls back to the default once it is gone", () => {
    setAccountsForTest(TWO);
    expect(chatAccount("c1", "claude")).toBe("default");
    expect(accountForSend("c1", "claude")).toEqual({});
    setChatAccount("c1", "claude", "work");
    expect(chatAccount("c1", "claude")).toBe("work");
    expect(accountForSend("c1", "claude")).toEqual({ account: "work" });
    // Another agent in the same chat runs on its own default.
    expect(chatAccount("c1", "codex")).toBe("default");
    // A new chat that the agent named with its own id keeps it.
    moveChatAccount("c1", "s-9");
    expect(chatAccount("s-9", "claude")).toBe("work");
    expect(chatAccount("c1", "claude")).toBe("default");
    // Removed in Settings: the chat goes back to the default.
    setAccountsForTest([claude("default", "Default")]);
    expect(chatAccount("s-9", "claude")).toBe("default");
    expect(accountForSend("s-9", "claude")).toEqual({});
  });
  it("sends the chat's pick as it is before the app has said which accounts it keeps", () => {
    // Just after a reload: the list is not read yet, and the chat is on Work.
    setChatAccount("c1", "claude", "work");
    expect(accountForSend("c1", "claude")).toEqual({ account: "work" });
    expect(accountForSend("c1", "codex")).toEqual({});
    // Once read, a pick that is gone falls back to the default.
    setAccountsForTest([claude("default", "Default")]);
    expect(accountForSend("c1", "claude")).toEqual({});
  });
});

describe("the relay's other account", () => {
  it("takes the same agent's first other account that is not out", () => {
    const three = [...TWO, claude("home", "Home")];
    expect(
      accountRelayChoice({
        vendor: "claude",
        accounts: three,
        readings: new Map(),
      }),
    ).toEqual(claude("work", "Work"));
    const readings = new Map([["claude:work", [window5h(100)]]]);
    expect(
      accountRelayChoice({ vendor: "claude", accounts: three, readings }),
    ).toEqual(claude("home", "Home"));
    expect(
      accountRelayChoice({
        vendor: "claude",
        account: "work",
        accounts: TWO,
        readings: new Map([["claude", [window5h(100)]]]),
      }),
    ).toBeNull();
    expect(
      accountRelayChoice({
        vendor: "claude",
        accounts: [claude("default", "Default")],
        readings: new Map(),
      }),
    ).toBeNull();
  });

  it("says the move in plain words the chat reads back as one line", () => {
    const words = accountRelayWords(
      { vendor: "claude", label: "5-hour limit" },
      "Work",
      "Default",
    );
    expect(words).toBe(
      "Continue where you stopped. This chat moved to your other Claude Code account (Work) because Default hit its 5-hour limit.",
    );
    expect(words).not.toContain(String.fromCharCode(0x2014));
    const move = accountMoveFrom(words);
    expect(move).toEqual({
      vendor: "claude",
      to: "Work",
      from: "Default",
      window: "5-hour limit",
      early: false,
    });
    // Not an agent relay, and an agent relay is not an account move.
    expect(relayFrom(words)).toBeNull();
    expect(
      accountMoveFrom(
        "Continue where you stopped. You were taking over from Claude Code, which hit its 5-hour limit.",
      ),
    ).toBeNull();
    if (!move) return;
    expect(accountMoveLine(move, null)).toBe(
      "Moved to your other Claude Code account (Work). Default hit its 5-hour limit.",
    );
    const early = accountMoveFrom(
      accountRelayWords(
        { vendor: "codex", label: "Weekly limit" },
        "Personal",
        "Work",
        true,
      ),
    );
    expect(early).toMatchObject({
      vendor: "codex",
      early: true,
      window: "weekly limit",
    });
  });
});

describe("the account picker", () => {
  it("shows nothing while the agent has one account", () => {
    setAccountsForTest([claude("default", "Default")]);
    const { container } = render(
      <AccountPicker
        vendor="claude"
        account="default"
        onPick={() => undefined}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("names the account, picks another, and signs in through the chat's terminal", async () => {
    const calls = bridge(["claude"]);
    setAccountsForTest(TWO);
    const onPick = vi.fn();
    render(
      <AccountPicker
        vendor="claude"
        account="default"
        chatId="c1"
        onPick={onPick}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: "Claude Code account: Default",
    });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("radio", { name: "Work" }));
    expect(onPick).toHaveBeenCalledWith("work");
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("button", { name: "Sign in to Default" }),
    );
    await waitFor(() =>
      expect(calls.agentSignIn).toHaveBeenCalledWith({
        vendor: "claude",
        account: "default",
      }),
    );
    // The chat's first shell types it in once it opens.
    await waitFor(() =>
      expect(takeTypedCommand("c1", 0)).toBe(
        "CLAUDE_CONFIG_DIR='/tmp/x/work' claude auth login",
      ),
    );
  });
});

describe("the account picker on New chat", () => {
  function renderNew(onAccount = vi.fn(), account = "default") {
    render(
      <NewChatView
        choice={{
          vendor: "claude",
          model: null,
          folder: null,
          mode: "edits",
        }}
        onChoice={() => undefined}
        folders={[]}
        live={null}
        threadId="draft-1"
        disabledReason={null}
        send={() => Promise.resolve(true)}
        stop={() => undefined}
        account={account}
        onAccount={onAccount}
      />,
      { wrapper },
    );
    return onAccount;
  }

  it("shows nothing while the agent has one account", async () => {
    bridge(["claude"], [claude("default", "Default")]);
    setAccountsForTest([claude("default", "Default")]);
    renderNew();
    await screen.findByRole("article", { name: "New chat" });
    expect(
      screen.queryByRole("button", { name: /^Claude Code account/ }),
    ).toBeNull();
  });

  it("picks the account the first message runs on, with two or more", async () => {
    bridge(["claude"]);
    setAccountsForTest(TWO);
    const onAccount = renderNew();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Claude Code account: Default",
      }),
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Work" }));
    expect(onAccount).toHaveBeenCalledWith("work");
    // No chat yet, so no terminal to sign in through.
    expect(screen.queryByRole("button", { name: /^Sign in to/ })).toBeNull();
  });
});

describe("the Limits view", () => {
  it("shows every agent and account, each window with its percent and reset, or No reading yet", async () => {
    bridge(["claude", "codex"]);
    setAccountsForTest(TWO);
    notePlan({
      vendor: "claude",
      billing: "subscription",
      limits: [
        window5h(42),
        {
          label: "Weekly limit",
          usedPercent: 81,
          windowMinutes: 10080,
          resetsAt: SOON,
        },
      ],
      at: new Date().toISOString(),
    });
    notePlan({
      vendor: "claude",
      account: "work",
      billing: "subscription",
      limits: [window5h(100)],
      at: new Date().toISOString(),
    });
    render(<LimitsView vendors={["claude", "codex"]} />);
    expect(screen.getByText("Default")).toBeInTheDocument();
    expect(screen.getByText("Work")).toBeInTheDocument();
    expect(screen.getByText("42% used")).toBeInTheDocument();
    expect(screen.getByText("81% used")).toBeInTheDocument();
    expect(screen.getByText("100% used")).toBeInTheDocument();
    expect(screen.getAllByText(`Resets ${clock(SOON)}`)).toHaveLength(3);
    expect(screen.getAllByText("5-hour limit")).toHaveLength(2);
    // Codex has one account and no reading.
    expect(screen.getByText("No reading yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Add account" })).toHaveLength(
      2,
    );
  });

  it("puts agents with no reading and no accounts on one line at the foot", () => {
    const vendors = [
      "claude",
      "codex",
      "gemini",
      "opencode",
      "cursor",
      "copilot",
    ];
    bridge(vendors);
    setAccountsForTest(TWO);
    notePlan({
      vendor: "gemini",
      billing: "subscription",
      limits: [window5h(10)],
      at: new Date().toISOString(),
    });
    render(<LimitsView vendors={vendors} />);
    // Gemini has a reading, so it keeps its own row; OpenCode has none.
    expect(screen.getByText("Gemini CLI")).toBeInTheDocument();
    // Copilot says its quotas in a chat: none seen yet. OpenCode and Cursor never say theirs.
    expect(
      screen.getByText("No usage seen yet from Copilot"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("OpenCode and Cursor don't report their limits"),
    ).toBeInTheDocument();
    expect(screen.queryByText("OpenCode")).not.toBeInTheDocument();
    // Codex can take another account, so it keeps its row and its Add account.
    expect(screen.getByText("Codex")).toBeInTheDocument();
  });

  it("in the popover, has no Add account and shows nothing for an agent with no reading", () => {
    bridge(["claude", "codex"]);
    setAccountsForTest([claude("default", "Default")]);
    notePlan({
      vendor: "claude",
      billing: "subscription",
      limits: [window5h(42)],
      at: new Date().toISOString(),
    });
    render(<LimitsView vendors={["claude", "codex", "cursor"]} compact />);
    expect(screen.getByText("42% used")).toBeInTheDocument();
    expect(screen.queryByText("Codex")).not.toBeInTheDocument();
    expect(screen.queryByText(/No usage seen yet/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        /report their limits|reports its limits|report its limits/,
      ),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("No reading yet")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add account" }),
    ).not.toBeInTheDocument();
  });

  it("adds an account and, outside a chat, shows the command that signs in", async () => {
    const calls = bridge(["claude"], [claude("default", "Default")]);
    render(<LimitsView vendors={["claude"]} manage />);
    fireEvent.click(screen.getByRole("button", { name: "Add account" }));
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Name of the new Claude Code account",
      }),
      { target: { value: "Personal" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(calls.addAgentAccount).toHaveBeenCalledWith({
        vendor: "claude",
        name: "Personal",
      }),
    );
    expect(
      await screen.findByText(
        "CLAUDE_CONFIG_DIR='/tmp/x/personal' claude auth login",
      ),
    ).toBeInTheDocument();
  });

  it("says why an account could not be added", async () => {
    const calls = bridge(["claude"], [claude("default", "Default")]);
    calls.addAgentAccount.mockResolvedValue({
      ok: false,
      error:
        "Claude Code already has an account called Work. Pick another name.",
    });
    render(<LimitsView vendors={["claude"]} chatId="c1" />);
    fireEvent.click(screen.getByRole("button", { name: "Add account" }));
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Name of the new Claude Code account",
      }),
      { target: { value: "Work" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add and sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Claude Code already has an account called Work. Pick another name.",
    );
  });
});

describe("the cards", () => {
  it("offers the other account as one click", () => {
    const onContinue = vi.fn();
    render(
      <AccountOfferCard
        limit={{ vendor: "claude", label: "5-hour limit", resetsAt: SOON }}
        from="Default"
        to="Work"
        onContinue={onContinue}
      />,
    );
    expect(
      screen.getByRole("heading", {
        name: "Claude Code (Default) hit its 5-hour limit",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Your other Claude Code account \(Work\) has usage left/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue on Work" }));
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it("says the move in the chat as one quiet line", () => {
    render(
      <AccountMoveEvent
        move={{
          vendor: "claude",
          to: "Work",
          from: "Default",
          window: "5-hour limit",
          early: false,
        }}
        at={null}
      />,
    );
    expect(
      screen.getByText(
        "Moved to your other Claude Code account (Work). Default hit its 5-hour limit.",
      ),
    ).toBeInTheDocument();
  });
});

describe("the relay with two accounts", () => {
  const ended = (more: Partial<LiveRun> = {}): LiveRun => ({
    prompt: "fix the receipt",
    sentAt: "2026-12-15T13:00:00.000Z",
    parts: [],
    running: false,
    error: "You've hit your limit",
    limit: { vendor: "claude", label: "5-hour limit", resetsAt: SOON },
    ...more,
  });

  function setup(more: Partial<LimitRelayInput> = {}) {
    const relay = vi.fn().mockResolvedValue(true);
    const switchAccount = vi.fn().mockResolvedValue(true);
    const input: LimitRelayInput = {
      chatId: "claude-1",
      vendor: "claude",
      account: "default",
      usage: null,
      run: null,
      stop: vi.fn(),
      relay,
      switchAccount,
      ...more,
    };
    const hook = renderHook((props: LimitRelayInput) => useLimitRelay(props), {
      wrapper,
      initialProps: input,
    });
    return { ...hook, relay, switchAccount, input };
  }

  it("moves to the other account first, in the same chat, by itself when set to", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"], relayMode: "auto" });
    const { rerender, relay, switchAccount, input } = setup();
    await waitFor(() => expect(window.harbor).toBeDefined());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    rerender({ ...input, run: ended() });
    await waitFor(() => expect(switchAccount).toHaveBeenCalledOnce());
    expect(switchAccount).toHaveBeenCalledWith(
      "work",
      "Continue where you stopped. This chat moved to your other Claude Code account (Work) because Default hit its 5-hour limit.",
    );
    expect(relay).not.toHaveBeenCalled();
  });

  it("asks first by default with the account card, then the next agent once the other account is out too", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"] });
    const { result, rerender, switchAccount, relay, input } = setup();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    rerender({ ...input, run: ended() });
    await waitFor(() => expect(result.current.card).not.toBeNull());
    const { unmount } = render(<>{result.current.card}</>);
    fireEvent.click(screen.getByRole("button", { name: "Continue on Work" }));
    expect(switchAccount).toHaveBeenCalledWith("work", expect.any(String));
    unmount();
    // Work runs out too: the chat goes to the next agent.
    rerender({
      ...input,
      account: "work",
      run: ended({
        sentAt: "2026-12-15T13:10:00.000Z",
        limit: {
          vendor: "claude",
          account: "work",
          label: "5-hour limit",
          resetsAt: SOON,
        },
      }),
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Continue on Work" }),
      ).toBeNull(),
    );
    render(<>{result.current.card}</>);
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue in Codex" }),
    );
    expect(relay).toHaveBeenCalledWith("codex", expect.any(String));
  });
});
