/**
 * The Threads page while it reads: switching chats holds the last one until
 * the next is in (dimmed only when slow, for at most `HOLD_MS`), a chat being
 * read shows its skeleton in the messages' place with the header and the box
 * already there, a failed read says why with Retry, and the skeleton waits
 * 150ms before it shows.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatReadError, ChatSkeleton, ThreadsSkeleton } from "./chat-skeleton";
import { HOLD_MS, useHeldView } from "./held-view";
import { type AgentThread, chatLines } from "./model";
import { type ChatReading, ThreadView } from "./thread-view";

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));

const THREAD: AgentThread = {
  id: "claude-1",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "fix/cart",
  cwd: "/Users/me/shop",
  at: "2026-12-10T11:00:00.000Z",
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const COMPOSER = { disabledReason: null, hint: null, send: vi.fn() };

const LINES = chatLines(
  [
    {
      role: "user",
      text: "Fix the cart total",
      at: "2026-12-10T10:00:00.000Z",
    },
    { role: "agent", text: "Fixed it.", at: "2026-12-10T10:01:00.000Z" },
  ],
  [],
);

function view(reading: ChatReading | null): React.ReactElement {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <ThreadView
        thread={THREAD}
        title="Fix the cart total"
        lines={LINES}
        note={null}
        live={null}
        composer={COMPOSER}
        reading={reading}
      />
    </QueryClientProvider>
  );
}

describe("useHeldView", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  type Props = { id: string; ready: boolean };
  const hook = (initial: Props) =>
    renderHook(
      ({ id, ready }: Props) =>
        useHeldView(id, ready, (waited) => `${id}${waited ? " waited" : ""}`),
      { initialProps: initial },
    );

  it("keeps the last chat while the next one is read, then shows the next", () => {
    const { result, rerender } = hook({ id: "a", ready: true });
    expect(result.current).toEqual({ view: "a", held: false, waited: false });

    rerender({ id: "b", ready: false });
    expect(result.current).toEqual({ view: "a", held: true, waited: false });

    rerender({ id: "b", ready: true });
    expect(result.current).toEqual({ view: "b", held: false, waited: false });
  });

  it(`stops holding after ${HOLD_MS}ms, and the next chat's skeleton shows at once`, () => {
    const { result, rerender } = hook({ id: "a", ready: true });
    rerender({ id: "b", ready: false });
    act(() => vi.advanceTimersByTime(HOLD_MS - 1));
    expect(result.current.held).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toEqual({
      view: "b waited",
      held: false,
      waited: true,
    });
  });

  it("holds nothing on the first chat, which shows its own skeleton", () => {
    const { result } = hook({ id: "a", ready: false });
    expect(result.current).toEqual({ view: "a", held: false, waited: false });
  });

  it("holds no empty page: the first chat after it shows its own skeleton", () => {
    const { result, rerender } = renderHook(
      ({ id, ready }: { id: string | null; ready: boolean }) =>
        useHeldView(id, ready, () => id ?? "empty"),
      { initialProps: { id: null as string | null, ready: true } },
    );
    expect(result.current.view).toBe("empty");
    rerender({ id: "a", ready: false });
    expect(result.current).toEqual({ view: "a", held: false, waited: false });
  });

  it("never holds a chat from two switches back: a skeleton gives way to the next skeleton at once", () => {
    const { result, rerender } = hook({ id: "a", ready: true });
    rerender({ id: "b", ready: false });
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(result.current.view).toBe("b waited");
    rerender({ id: "c", ready: false });
    expect(result.current).toEqual({
      view: "c waited",
      held: false,
      waited: true,
    });
  });

  it("gives each read its own hold, back to an earlier chat included", () => {
    const { result, rerender } = hook({ id: "a", ready: true });
    rerender({ id: "b", ready: false });
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(result.current.waited).toBe(true);
    rerender({ id: "b", ready: true });
    rerender({ id: "c", ready: false });
    expect(result.current).toEqual({ view: "b", held: true, waited: false });
    rerender({ id: "a", ready: false });
    expect(result.current).toEqual({ view: "b", held: true, waited: false });
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(result.current.view).toBe("a waited");
  });
});

describe("a chat being read", () => {
  it("draws the skeleton in the messages' place, with the header and the box already there", () => {
    const { container } = render(view({ state: "reading", waited: false }));
    expect(container.querySelector("[data-chat-skeleton]")).not.toBeNull();
    expect(container.querySelector("[data-chat-lines]")).toBeNull();
    expect(screen.queryByText("Fixed it.")).toBeNull();
    // The header names the chat and its branch; the box takes words now.
    expect(
      screen.getByRole("article", { name: "Fix the cart total" }),
    ).toBeTruthy();
    expect(screen.getAllByText("fix/cart").length).toBeGreaterThan(0);
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it("swaps the skeleton for the chat, which fades in, in the same column", () => {
    const { container, rerender } = render(
      view({ state: "reading", waited: false }),
    );
    const column = container.querySelector(
      "[data-chat-skeleton]",
    )?.parentElement;
    rerender(view(null));
    const lines = container.querySelector("[data-chat-lines]");
    expect(container.querySelector("[data-chat-skeleton]")).toBeNull();
    expect(lines?.parentElement).toBe(column);
    expect(lines?.className).toContain("fade-in-0");
    expect(lines?.className).toContain("duration-fast");
    expect(screen.getByText("Fixed it.")).toBeTruthy();
  });

  it("shows the whole chat in place after its skeleton, even when Harbor's short copy is its start", () => {
    const kept = LINES.slice(0, 1);
    const draw = (lines: typeof LINES, reading: ChatReading | null) => (
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={THREAD}
          lines={lines}
          note={null}
          live={null}
          composer={COMPOSER}
          reading={reading}
        />
      </QueryClientProvider>
    );
    const { container, rerender } = render(
      draw(kept, { state: "reading", waited: false }),
    );
    rerender(draw(LINES, null));
    expect(screen.getByText("Fixed it.")).toBeTruthy();
    // No row rises or fades on its own: only the column's 150ms fade runs.
    const moved = [
      ...container.querySelectorAll<HTMLElement>("[data-chat-lines] *"),
    ].filter(
      (el) => el.style.opacity === "0" || /translateY/.test(el.style.transform),
    );
    expect(moved).toEqual([]);
  });

  it("says why a read failed, with Retry, and still shows what Harbor kept", () => {
    const onRetry = vi.fn();
    render(
      view({
        state: "failed",
        reason: "harbor threads exited with code 1.",
        onRetry,
        retrying: false,
      }),
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Harbor could not read this chat: harbor threads exited with code 1.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByText("Fixed it.")).toBeTruthy();
  });
});

describe("the skeletons", () => {
  it("wait 150ms before they show, unless the page already waited", () => {
    const { container, rerender } = render(<ChatSkeleton />);
    const group = container.querySelector("[data-chat-skeleton]");
    expect(group?.className).toContain("skeleton-group");
    expect((group as HTMLElement).style.animationDelay).toBe("");
    rerender(<ChatSkeleton waited />);
    expect((group as HTMLElement).style.animationDelay).toBe("0s");
  });

  it("hold still under reduced motion", () => {
    const { container } = render(<ThreadsSkeleton listWidth={320} />);
    const bars = container.querySelectorAll(".animate-pulse");
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) {
      expect(bar.className).toContain("motion-reduce:animate-none");
    }
  });

  it("draw the list at its own width and its rows at 44px", () => {
    const { container } = render(<ThreadsSkeleton listWidth={300} rows={4} />);
    const list = container.querySelector<HTMLElement>(
      "[data-threads-skeleton] > div[aria-hidden]",
    );
    expect(list?.style.width).toBe("300px");
    // 5px above and below two 16px lines with 2px between: the real row.
    const row = list?.querySelectorAll(".py-\\[5px\\]");
    expect(row?.length).toBe(4);
  });

  it("say a failed read in one sentence, whatever stop the reason ends on", () => {
    render(<ChatReadError reason="It timed out." onRetry={vi.fn()} retrying />);
    expect(screen.getByRole("alert").textContent).toContain(
      "Harbor could not read this chat: It timed out.",
    );
    expect(screen.getByRole("button", { name: "Retrying" })).toHaveProperty(
      "disabled",
      true,
    );
  });
});
