import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AgentThread } from "./model";
import { recentFolders } from "./model";
import { folderRows, NewChatButton } from "./new-chat-button";

function thread(
  id: string,
  cwd: string | null,
  extra: Partial<AgentThread> = {},
): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: null,
    branch: null,
    cwd,
    at: "2026-12-12T10:00:00.000Z",
    prompts: [],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...extra,
  };
}

// Newest first, as the page keeps them.
const THREADS = [
  thread("a", "/Users/me/shop-api", { repo: "shop", branch: "fix/cart" }),
  thread("b", "/Users/me/harbor", { repo: "harbor", branch: "master" }),
  thread("c", "/Users/me/shop-api", { repo: "shop", branch: "old" }),
  thread("d", null),
  thread("e", "/Users/me/notes"),
];
const ROWS = folderRows(THREADS, recentFolders(THREADS));

function openMenu(): HTMLElement {
  fireEvent.pointerDown(
    screen.getByRole("button", { name: "New chat in a folder" }),
    { button: 0, ctrlKey: false },
  );
  return screen.getByRole("menu");
}

describe("folderRows", () => {
  it("names each folder once, newest first, with its newest chat's repo and branch", () => {
    expect(ROWS).toEqual([
      {
        path: "/Users/me/shop-api",
        name: "shop-api",
        repo: "shop",
        branch: "fix/cart",
      },
      {
        path: "/Users/me/harbor",
        name: "harbor",
        repo: "harbor",
        branch: "master",
      },
      { path: "/Users/me/notes", name: "notes", repo: null, branch: null },
    ]);
  });
});

describe("NewChatButton", () => {
  it("starts a chat from its main half, with no pencil icon", () => {
    const onNew = vi.fn();
    render(<NewChatButton folders={ROWS} onNew={onNew} onNewIn={vi.fn()} />);
    const main = screen.getByRole("button", { name: "New chat" });
    expect(main.querySelector("svg")).toBeNull();
    fireEvent.click(main);
    expect(onNew).toHaveBeenCalledOnce();
  });

  it("joins the two halves in one group", () => {
    render(<NewChatButton folders={ROWS} onNew={vi.fn()} onNewIn={vi.fn()} />);
    const group = screen.getByRole("group", { name: "New chat" });
    expect(within(group).getAllByRole("button")).toHaveLength(2);
  });

  it("lists the folders by name with repo and branch, and starts New chat in the one picked", () => {
    const onNewIn = vi.fn();
    render(<NewChatButton folders={ROWS} onNew={vi.fn()} onNewIn={onNewIn} />);
    const menu = openMenu();
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "shop-apishop · fix/cart",
      // The repo is the folder's own name, so only the branch shows.
      "harbormaster",
      "notes",
    ]);
    expect(items[0]).toHaveAttribute("title", "~/shop-api");
    fireEvent.click(items[1]!);
    expect(onNewIn).toHaveBeenCalledWith("/Users/me/harbor");
  });

  it("opens from the keyboard onto the first folder", () => {
    render(<NewChatButton folders={ROWS} onNew={vi.fn()} onNewIn={vi.fn()} />);
    fireEvent.keyDown(
      screen.getByRole("button", { name: "New chat in a folder" }),
      { key: "ArrowDown" },
    );
    const first = within(screen.getByRole("menu")).getAllByRole("menuitem")[0];
    expect(first).toHaveFocus();
  });

  it("keeps the menu open to a folder while New chat is already open", () => {
    render(
      <NewChatButton
        folders={ROWS}
        onNew={vi.fn()}
        onNewIn={vi.fn()}
        newDisabled
      />,
    );
    expect(screen.getByRole("button", { name: "New chat" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "New chat in a folder" }),
    ).toBeEnabled();
  });

  it("disables the chevron when no chat has run in a folder yet", () => {
    render(<NewChatButton folders={[]} onNew={vi.fn()} onNewIn={vi.fn()} />);
    expect(
      screen.getByRole("button", { name: "New chat in a folder" }),
    ).toBeDisabled();
  });
});
