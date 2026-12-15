// The limit relay on the page (use-limit-relay.tsx): a run that ended on a
// limit moves the chat by itself or offers to, and the 90% warning shows once.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeChatPrefs } from "./chat-prefs";
import { resetPlans } from "./live-plan";
import type { PlanLimit } from "./model";
import {
  type LimitRelayInput,
  resetLimitRelay,
  useLimitRelay,
} from "./use-limit-relay";
import type { LiveRun } from "./use-thread-run";

const SOON = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

function bridge(installed: readonly string[]): void {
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

const ended = (more: Partial<LiveRun> = {}): LiveRun => ({
  prompt: "fix the receipt",
  sentAt: "2026-12-15T13:00:00.000Z",
  parts: [],
  running: false,
  error: "You've hit your limit",
  limit: { vendor: "claude", label: "5-hour limit", resetsAt: SOON },
  ...more,
});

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

function setup(more: Partial<LimitRelayInput> = {}) {
  const relay = vi.fn().mockResolvedValue(true);
  const stop = vi.fn();
  const input: LimitRelayInput = {
    chatId: "claude-1",
    vendor: "claude",
    usage: null,
    run: null,
    stop,
    relay,
    ...more,
  };
  const hook = renderHook((props: LimitRelayInput) => useLimitRelay(props), {
    wrapper,
    initialProps: input,
  });
  return { ...hook, relay, stop, input };
}

beforeEach(() => {
  window.localStorage.clear();
  resetPlans();
  resetLimitRelay();
});

afterEach(() => {
  delete window.harbor;
  window.localStorage.clear();
});

describe("a run that ended on a limit", () => {
  it("asks first by default: one click continues in the next agent", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"] });
    const { result, rerender, relay, input } = setup();
    await waitFor(() => expect(result.current).toBeDefined());
    rerender({ ...input, run: ended() });
    await waitFor(() => expect(result.current.card).not.toBeNull());
    expect(relay).not.toHaveBeenCalled();
    render(<>{result.current.card}</>);
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue in Codex" }),
    );
    expect(relay).toHaveBeenCalledWith(
      "codex",
      "Continue where you stopped. You were taking over from Claude Code, which hit its 5-hour limit.",
    );
  });

  it("moves the chat by itself when set to, once per run", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"], relayMode: "auto" });
    const { rerender, relay, input } = setup();
    // The catalog is read first: before it no agent is known to be installed.
    await new Promise((resolve) => setTimeout(resolve, 20));
    rerender({ ...input, run: ended() });
    await waitFor(() => expect(relay).toHaveBeenCalledOnce());
    rerender({ ...input, run: ended() });
    expect(relay).toHaveBeenCalledOnce();
  });

  it("with no other agent installed, says what happened and the way out", async () => {
    bridge(["claude"]);
    const { result, rerender, input } = setup();
    rerender({ ...input, run: ended() });
    await waitFor(() => expect(result.current.card).not.toBeNull());
    render(<>{result.current.card}</>);
    expect(
      screen.getByRole("heading", { name: "Claude Code hit its 5-hour limit" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Change order" }),
    ).toBeInTheDocument();
  });

  it("a run that ended for another reason does nothing", async () => {
    bridge(["claude", "codex"]);
    const { result, rerender, relay, input } = setup();
    rerender({ ...input, run: ended({ limit: undefined, error: "Stopped." }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.card).toBeNull();
    expect(relay).not.toHaveBeenCalled();
  });
});

describe("the meter and the warning", () => {
  const close: PlanLimit = {
    label: "5-hour limit",
    usedPercent: 91,
    windowMinutes: 300,
    resetsAt: SOON,
  };

  it("no reading: no meter, no warning", () => {
    bridge(["claude", "codex"]);
    const { result } = setup();
    expect(result.current.meter).toBeNull();
    expect(result.current.card).toBeNull();
  });

  it("warns once per chat at 90%, from the chat's own reading", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"] });
    const { result, unmount } = setup({ usage: { limits: [close] } });
    expect(result.current.meter).not.toBeNull();
    await waitFor(() => expect(result.current.card).not.toBeNull());
    render(<>{result.current.card}</>);
    expect(
      screen.getByText(/Claude Code has about 9% left until/),
    ).toBeInTheDocument();
    unmount();
    const again = setup({ usage: { limits: [close] } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(again.result.current.card).toBeNull();
  });

  it("drops Claude Code's warning once the chat has moved to Codex", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"] });
    const { result, rerender, input } = setup({ usage: { limits: [close] } });
    await waitFor(() => expect(result.current.card).not.toBeNull());
    rerender({ ...input, vendor: "codex", usage: null });
    expect(result.current.card).toBeNull();
  });

  it("never warns about an agent that already ran out, in any chat", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"] });
    const first = setup({
      chatId: "claude-1",
      usage: { limits: [close] },
      run: ended(),
    });
    await waitFor(() => expect(first.result.current.card).not.toBeNull());
    first.unmount();
    const next = setup({ chatId: "codex-2", usage: { limits: [close] } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(next.result.current.card).toBeNull();
  });

  it("a run that ran out replaces the warning with the offer", async () => {
    bridge(["claude", "codex"]);
    writeChatPrefs({ relayOrder: ["codex", "claude"] });
    const { result, rerender, input } = setup({ usage: { limits: [close] } });
    await waitFor(() => expect(result.current.card).not.toBeNull());
    rerender({ ...input, usage: { limits: [close] }, run: ended() });
    await waitFor(() => {
      render(<>{result.current.card}</>);
      expect(
        screen.getByRole("button", { name: /^Continue in/ }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/has about 9% left/)).toBeNull();
  });
});
