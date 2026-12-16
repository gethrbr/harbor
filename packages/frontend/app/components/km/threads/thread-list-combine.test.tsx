/**
 * Combine under the list: picked chats (Cmd+click) become one new chat on
 * one agent (`combine.ts`, `use-combine.ts`). The bar's main button starts it
 * on the newest picked chat's agent; its arrow picks another.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentThread } from "./model";
import { ThreadList, type ThreadRowActions } from "./thread-list";
import { resetSelection } from "./thread-selection";

const NOW = new Date("2026-12-16T12:00:00.000Z");

function thread(id: string, overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "main",
    cwd: "/Users/me/shop",
    at: "2026-12-16T10:00:00.000Z",
    prompts: [{ text: `words of ${id}`, at: "2026-12-16T10:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    title: `Chat ${id}`,
    ...overrides,
  };
}

const CART = thread("cart", { at: "2026-12-16T09:00:00.000Z" });
const COUPONS = thread("coupons", {
  vendor: "codex",
  at: "2026-12-16T11:00:00.000Z",
});
const BLOG = thread("blog", { repo: "blog", cwd: "/Users/me/blog" });

function renderList(
  threads: AgentThread[],
  combine: ThreadRowActions["combine"],
): void {
  render(
    <ThreadList
      threads={threads}
      total={threads.length}
      openId={null}
      onOpen={vi.fn()}
      filter={{ query: "", repo: null, agent: null }}
      onFilter={vi.fn()}
      repos={[]}
      agents={[]}
      now={NOW}
      actions={{
        rename: vi.fn(),
        pin: vi.fn(),
        archive: vi.fn(),
        ...(combine ? { combine } : {}),
      }}
    />,
  );
}

function pick(id: string): void {
  const row = document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`);
  if (!row) throw new Error(`No row for ${id}`);
  fireEvent.click(row, { metaKey: true });
}

afterEach(() => {
  resetSelection();
  window.localStorage.clear();
});

describe("Combine under the list", () => {
  it("starts on the newest picked chat's agent, with every picked chat, and lets go", () => {
    const start = vi.fn();
    renderList([CART, COUPONS], {
      agents: ["claude", "codex"],
      start,
    });
    pick("cart");
    pick("coupons");
    const bar = screen.getByRole("toolbar", { name: "2 chats picked" });
    fireEvent.click(
      within(bar).getByRole("button", { name: /Combine into Codex/ }),
    );
    expect(start).toHaveBeenCalledTimes(1);
    const [chats, vendor] = start.mock.calls[0] ?? [];
    expect(vendor).toBe("codex");
    expect((chats as AgentThread[]).map((chat) => chat.id).sort()).toEqual([
      "cart",
      "coupons",
    ]);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("the arrow combines into another installed agent", () => {
    const start = vi.fn();
    renderList([CART, COUPONS], { agents: ["claude", "codex"], start });
    pick("cart");
    pick("coupons");
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Combine into another agent" }),
      { button: 0, pointerType: "mouse" },
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Combine into Claude Code/ }),
    );
    expect(start.mock.calls[0]?.[1]).toBe("claude");
  });

  it("is not offered for one chat", () => {
    renderList([CART, COUPONS], { agents: ["claude"], start: vi.fn() });
    pick("cart");
    const bar = screen.getByRole("toolbar", { name: "1 chat picked" });
    expect(within(bar).queryByRole("button", { name: /Combine/ })).toBeNull();
  });

  it("rests, and says why, for chats of two projects", () => {
    const start = vi.fn();
    renderList([CART, BLOG], { agents: ["claude"], start });
    pick("cart");
    pick("blog");
    const bar = screen.getByRole("toolbar", { name: "2 chats picked" });
    const button = within(bar).getByRole("button", {
      name: /Combine into Claude Code/,
    });
    expect(button).toBeDisabled();
    expect(bar).toHaveTextContent(
      "Combine works on chats of one project. These are in more than one.",
    );
  });

  it("falls back to an installed agent when the newest chat's agent is not one", () => {
    const start = vi.fn();
    renderList([CART, thread("cursor-1", { vendor: "cursor" })], {
      agents: ["claude"],
      start,
    });
    pick("cart");
    pick("cursor-1");
    fireEvent.click(
      screen.getByRole("button", { name: /Combine into Claude Code/ }),
    );
    expect(start.mock.calls[0]?.[1]).toBe("claude");
  });

  it("has no Combine when the page cannot start chats", () => {
    renderList([CART, COUPONS], undefined);
    pick("cart");
    pick("coupons");
    expect(screen.queryByRole("button", { name: /Combine/ })).toBeNull();
  });
});
