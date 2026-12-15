import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { memorySentence } from "./memory-card";
import type { AgentThread } from "./model";
import { SEEN_KEY } from "./seen";
import {
  elapsedLabel,
  listItems,
  showRowByKey,
  ThreadList,
  type ThreadRowActions,
} from "./thread-list";
import { resetSelection } from "./thread-selection";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function thread(overrides: Partial<AgentThread> = {}): AgentThread {
  const made: AgentThread = {
    id: "s1",
    vendor: "claude",
    originUrl: null,
    repo: "harbor-cloud",
    branch: "main",
    cwd: "/Users/me/harbor",
    at: "2026-12-10T11:10:00.000Z",
    prompts: [{ text: "fix the login", at: "2026-12-10T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
  // The CLI names a chat (`title`); here, by its first prompt, so these tests stay on the list.
  return { ...made, title: made.title ?? made.prompts[0]?.text };
}

const THREADS = [
  thread({
    id: "open",
    prompts: [{ text: "open one", at: NOW.toISOString() }],
  }),
  thread({
    id: "moved",
    at: "2026-12-10T11:50:00.000Z",
    prompts: [{ text: "שלום עולם", at: "2026-12-10T11:00:00.000Z" }],
  }),
  thread({
    id: "busy",
    vendor: "codex",
    at: "2026-12-10T11:55:00.000Z",
    prompts: [{ text: "still going", at: "2026-12-10T11:00:00.000Z" }],
  }),
  thread({
    id: "old",
    at: "2026-12-09T09:00:00.000Z",
    prompts: [{ text: "yesterday's", at: "2026-12-09T09:00:00.000Z" }],
  }),
];

function renderList(onOpen = vi.fn()): ReturnType<typeof render> {
  return render(
    <ThreadList
      threads={THREADS}
      total={THREADS.length}
      firstFew={Infinity}
      openId="open"
      onOpen={onOpen}
      filter={{ query: "", repo: null, agent: null }}
      onFilter={vi.fn()}
      repos={[]}
      agents={[]}
      now={NOW}
      running={new Set(["busy"])}
      runStarts={new Map([["busy", Date.now() - 83_000]])}
    />,
  );
}

function row(name: string): HTMLElement {
  const found = screen
    .getAllByRole("button")
    .find((button) => button.textContent?.includes(name));
  if (!found) throw new Error(`No row for ${name}`);
  return found;
}

describe("listItems", () => {
  it("puts the project's name with its count over its chats, newest first", () => {
    const items = listItems(THREADS, NOW, undefined, undefined, {
      firstFew: Infinity,
    });
    expect(items.map((item) => item.kind)).toEqual([
      "project",
      "thread",
      "thread",
      "thread",
      "thread",
    ]);
    expect(items[0]).toMatchObject({
      label: "harbor-cloud",
      count: 4,
      folded: false,
      folder: "/Users/me/harbor",
    });
  });
});

describe("ThreadList", () => {
  afterEach(() => window.localStorage.clear());

  it("marks a thread that moved on since you looked, but not the open one or a running one", () => {
    window.localStorage.setItem(
      SEEN_KEY,
      JSON.stringify({ since: "2026-12-10T11:30:00.000Z", at: {} }),
    );
    renderList();
    expect(
      within(row("שלום עולם")).getByText("New since you last looked."),
    ).toBeInTheDocument();
    expect(
      within(row("open one")).queryByText("New since you last looked."),
    ).toBeNull();
    expect(
      within(row("still going")).queryByText("New since you last looked."),
    ).toBeNull();
    expect(
      within(row("yesterday's")).queryByText("New since you last looked."),
    ).toBeNull();
  });

  it("sweeps a running thread's title and counts its time, not the word Answering", () => {
    renderList();
    const busy = row("still going");
    // The word stays for a screen reader only; the eye gets the sweep and the timer.
    expect(within(busy).getByText("Answering")).toHaveClass("sr-only");
    expect(within(busy).getByText("still going").closest("[dir]")).toHaveClass(
      "shimmer-title",
    );
    expect(within(busy).getByText(/^1:2\d$/)).toBeInTheDocument();
    expect(
      within(row("yesterday's")).getByText("yesterday's").closest("[dir]"),
    ).not.toHaveClass("shimmer-title");
  });

  it("leaves the open chat's timer to the chat, so a run shows one timer", () => {
    render(
      <ThreadList
        threads={THREADS}
        total={THREADS.length}
        firstFew={Infinity}
        openId="busy"
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={NOW}
        running={new Set(["busy"])}
        runStarts={new Map([["busy", Date.now() - 83_000]])}
      />,
    );
    const busy = row("still going");
    expect(within(busy).queryByText(/^\d+:\d{2}$/)).toBeNull();
    expect(within(busy).getByText("still going").closest("[dir]")).toHaveClass(
      "shimmer-title",
    );
  });

  it("counts a running answer's time in minutes, and hours past one", () => {
    expect(elapsedLabel(0)).toBe("0:00");
    expect(elapsedLabel(42_000)).toBe("0:42");
    expect(elapsedLabel(725_000)).toBe("12:05");
    expect(elapsedLabel(3_730_000)).toBe("1:02:10");
  });

  it("keeps a right-to-left title in its own direction", () => {
    renderList();
    expect(screen.getByText("שלום עולם").closest("[dir]")).toHaveAttribute(
      "dir",
      "auto",
    );
  });

  it("opens the thread a row is for", () => {
    const onOpen = vi.fn();
    renderList(onOpen);
    fireEvent.click(row("yesterday's"));
    expect(onOpen).toHaveBeenCalledWith("old");
    expect(row("open one")).toHaveAttribute("aria-current", "true");
  });

  it("keeps a new chat's row in place when the list reads it under the id its agent named it", () => {
    const list = (
      threads: readonly AgentThread[],
      rowKeys?: ReadonlyMap<string, string>,
    ): React.ReactElement => (
      <ThreadList
        threads={threads}
        total={threads.length}
        firstFew={Infinity}
        openId={threads[0]?.id ?? null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={NOW}
        rowKeys={rowKeys}
      />
    );
    const standIn = thread({
      id: "draft-1",
      vendor: "antigravity",
      at: NOW.toISOString(),
      prompts: [{ text: "fix the cart", at: NOW.toISOString() }],
    });
    const view = render(list([standIn, ...THREADS.slice(1)]));
    const before = row("fix the cart");
    // Read under agy's own id, the row is the same one, not a second fading in.
    view.rerender(
      list(
        [{ ...standIn, id: "agy-1" }, ...THREADS.slice(1)],
        new Map([["agy-1", "draft-1"]]),
      ),
    );
    expect(row("fix the cart")).toBe(before);
    expect(screen.getAllByText("fix the cart")).toHaveLength(1);
    // A kept key another row goes by is not taken: that row keeps its own.
    const moved = row("שלום עולם");
    view.rerender(
      list(
        [{ ...standIn, id: "agy-1" }, ...THREADS.slice(1)],
        new Map([["agy-1", "moved"]]),
      ),
    );
    expect(row("שלום עולם")).toBe(moved);
    expect(screen.getAllByText("שלום עולם")).toHaveLength(1);
  });
});

describe("memorySentence", () => {
  it("lists what Harbor sent, in plain words", () => {
    expect(
      memorySentence(
        thread({
          delivery: { start: 1, updates: 2, afterCompact: 1, nothingNew: 4 },
        }),
      ),
    ).toBe(
      "Harbor gave Claude Code the rules with the first prompt, 2 updates as the work moved and the rules again once after compaction.",
    );
  });

  it("says when Harbor sent nothing", () => {
    expect(
      memorySentence(
        thread({
          delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 3 },
        }),
      ),
    ).toMatch(/^Harbor sent nothing in this chat\./);
  });
});

describe("ThreadList keys", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("End, Home, PageDown and the arrows move to a row and open it", () => {
    const onOpen = vi.fn();
    renderList(onOpen);
    const first = row("open one");
    first.focus();
    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(row("yesterday's"));
    expect(onOpen).toHaveBeenLastCalledWith("old");
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
    expect(document.activeElement).toBe(first);
    expect(onOpen).toHaveBeenLastCalledWith("open");
    fireEvent.keyDown(first, { key: "PageDown" });
    expect(document.activeElement).toBe(row("yesterday's"));
    fireEvent.keyDown(document.activeElement as HTMLElement, {
      key: "ArrowUp",
    });
    expect(onOpen).toHaveBeenCalledTimes(4);
  });

  it("J and K on a row move focus with the open row, and hover waits for the pointer", () => {
    const onOpen = vi.fn();
    renderList(onOpen);
    const first = row("open one");
    first.focus();
    fireEvent.keyDown(first, { key: "j" });
    expect(document.activeElement).not.toBe(first);
    expect(onOpen).toHaveBeenCalledTimes(1);
    const list = first.closest("[data-thread-list]") as HTMLElement;
    expect(list.hasAttribute("data-key-nav")).toBe(true);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "k" });
    expect(document.activeElement).toBe(first);
    fireEvent.pointerMove(list);
    expect(list.hasAttribute("data-key-nav")).toBe(false);
    // Cmd+J is not a list key.
    fireEvent.keyDown(first, { key: "j", metaKey: true });
    expect(document.activeElement).toBe(first);
  });

  it("a page key that opens a thread brings the focus ring along from the list", () => {
    renderList();
    const first = row("open one");
    first.focus();
    showRowByKey("old");
    expect(document.activeElement).toBe(row("yesterday's"));
    // Focus elsewhere stays there.
    const box = document.createElement("textarea");
    document.body.append(box);
    box.focus();
    showRowByKey("open");
    expect(document.activeElement).toBe(box);
    box.remove();
  });

  it("keeps the key from the page, so the page does not move a second time", () => {
    renderList();
    const first = row("open one");
    const press = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    first.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });
});

describe("the row menu's keys", () => {
  function openMenu(actions: ThreadRowActions): HTMLElement {
    render(
      <ThreadList
        threads={THREADS}
        total={THREADS.length}
        firstFew={Infinity}
        openId="open"
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={NOW}
        running={new Set()}
        actions={actions}
      />,
    );
    const button = screen.getAllByRole("button", { name: "Thread actions" })[0];
    fireEvent.pointerDown(button, { button: 0, pointerType: "mouse" });
    return screen.getByRole("menu");
  }

  it("P, E and N do what the menu shows, on that row, and close it", () => {
    const actions = { rename: vi.fn(), pin: vi.fn(), archive: vi.fn() };
    fireEvent.keyDown(openMenu(actions), { key: "p" });
    expect(actions.pin).toHaveBeenCalledWith(THREADS[0].id, true);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.keyDown(openMenu(actions), { key: "e" });
    expect(actions.archive).toHaveBeenCalledWith(THREADS[0].id, true);

    // N opens the row's name field; the rename itself is saved on Enter.
    fireEvent.keyDown(openMenu(actions), { key: "n" });
    expect(
      screen.getByRole("textbox", { name: "Thread name" }),
    ).toBeInTheDocument();
  });

  it("leaves other keys and Cmd+P to the menu", () => {
    const actions = { rename: vi.fn(), pin: vi.fn(), archive: vi.fn() };
    const menu = openMenu(actions);
    fireEvent.keyDown(menu, { key: "p", metaKey: true });
    fireEvent.keyDown(menu, { key: "x" });
    expect(actions.pin).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });
});

describe("picking many chats for one action", () => {
  afterEach(() => resetSelection());

  function renderPicking(onOpen = vi.fn()): {
    actions: ThreadRowActions & {
      archive: ReturnType<typeof vi.fn>;
      pin: ReturnType<typeof vi.fn>;
      markUnread: ReturnType<typeof vi.fn>;
    };
    onOpen: ReturnType<typeof vi.fn>;
  } {
    const actions = {
      rename: vi.fn(),
      pin: vi.fn(),
      archive: vi.fn(),
      markUnread: vi.fn(),
    };
    render(
      <ThreadList
        threads={THREADS}
        total={THREADS.length}
        firstFew={Infinity}
        openId="open"
        onOpen={onOpen}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={NOW}
        actions={actions}
      />,
    );
    return { actions, onOpen };
  }

  it("Cmd+click picks rows (the open one along) and marks them all done", () => {
    const { actions, onOpen } = renderPicking();
    fireEvent.click(row("still going"), { metaKey: true });
    expect(onOpen).not.toHaveBeenCalled();
    const bar = screen.getByRole("toolbar", { name: "2 chats picked" });
    fireEvent.click(within(bar).getByRole("button", { name: "Mark as done" }));
    expect(actions.archive.mock.calls.sort()).toEqual([
      ["busy", true],
      ["open", true],
    ]);
    // Done: the bar goes.
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("Shift+click picks the run of rows from the open one, and pins them", () => {
    const { actions } = renderPicking();
    fireEvent.click(row("yesterday's"), { shiftKey: true });
    const bar = screen.getByRole("toolbar", { name: "4 chats picked" });
    fireEvent.click(within(bar).getByRole("button", { name: "Pin" }));
    expect(actions.pin).toHaveBeenCalledTimes(4);
  });

  it("Cmd+click on a picked row takes it out; Esc lets go of all; a plain click opens", () => {
    const { onOpen } = renderPicking();
    fireEvent.click(row("still going"), { metaKey: true });
    fireEvent.click(row("still going"), { metaKey: true });
    expect(screen.getByRole("toolbar", { name: "1 chat picked" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("toolbar")).toBeNull();
    fireEvent.click(row("still going"));
    expect(onOpen).toHaveBeenCalledWith("busy");
  });

  it("Mark as read clears the dots of every picked chat", () => {
    const { actions } = renderPicking();
    fireEvent.click(row("still going"), { metaKey: true });
    fireEvent.click(
      within(screen.getByRole("toolbar")).getByRole("button", {
        name: "Mark as read",
      }),
    );
    expect(actions.markUnread.mock.calls.sort()).toEqual([
      ["busy", false],
      ["open", false],
    ]);
    const seen = JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? "{}") as {
      at: Record<string, string>;
    };
    expect(Object.keys(seen.at)).toEqual(
      expect.arrayContaining(["busy", "open"]),
    );
  });
});
