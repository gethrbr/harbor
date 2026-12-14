import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";

import type { AgentThread } from "./model";
import {
  listItems,
  PINNED_LABEL,
  RENAME_EVENT,
  ThreadList,
  type ThreadRowActions,
} from "./thread-list";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function thread(id: string, overrides: Partial<AgentThread> = {}): AgentThread {
  const made: AgentThread = {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor-cloud",
    branch: "main",
    cwd: "/Users/me/harbor",
    at: "2026-12-10T11:10:00.000Z",
    prompts: [{ text: `words of ${id}`, at: "2026-12-10T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
  // The CLI names a chat (`title`); here, by its first prompt, so these tests stay on the list.
  return { ...made, title: made.title ?? made.prompts[0]?.text };
}

const PINNED = thread("pinned", { at: "2026-12-08T09:00:00.000Z" });
const TODAY = thread("today");
const THREADS = [PINNED, TODAY];

function actions(): {
  rename: Mock<ThreadRowActions["rename"]>;
  pin: Mock<ThreadRowActions["pin"]>;
  archive: Mock<ThreadRowActions["archive"]>;
} {
  return {
    rename: vi.fn<ThreadRowActions["rename"]>(),
    pin: vi.fn<ThreadRowActions["pin"]>(),
    archive: vi.fn<ThreadRowActions["archive"]>(),
  };
}

function renderList(
  props: Partial<React.ComponentProps<typeof ThreadList>> = {},
): ReturnType<typeof render> {
  return render(
    <ThreadList
      threads={THREADS}
      total={THREADS.length}
      openId="today"
      onOpen={vi.fn()}
      filter={{ query: "", repo: null, agent: null }}
      onFilter={vi.fn()}
      repos={[]}
      agents={[]}
      now={NOW}
      pinned={new Set(["pinned"])}
      {...props}
    />,
  );
}

function rowOf(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`);
  if (!found) throw new Error(`No row for ${id}`);
  return found;
}

afterEach(() => {
  window.localStorage.clear();
});

describe("listItems with pins", () => {
  it("puts the pinned threads under one Pinned heading, before the projects", () => {
    const items = listItems(THREADS, NOW, new Set(["pinned"]));
    expect(items).toEqual([
      { kind: "day", label: PINNED_LABEL, count: 1 },
      { kind: "thread", thread: PINNED, named: true },
      expect.objectContaining({ kind: "project", count: 1, folded: false }),
      { kind: "thread", thread: TODAY },
    ]);
  });
});

describe("ThreadList marks", () => {
  it("shows the name you gave a thread, and Pinned over the pinned ones", () => {
    renderList({ names: { today: "Login bug" } });
    expect(rowOf("today")).toHaveTextContent("Login bug");
    expect(rowOf("today")).not.toHaveTextContent("words of today");
    expect(
      screen.getByRole("heading", { name: /^Pinned/ }),
    ).toBeInTheDocument();
  });

  it("has no menu without actions", () => {
    renderList();
    expect(
      screen.queryByRole("button", { name: "Thread actions" }),
    ).not.toBeInTheDocument();
  });

  it("a right click opens the row's menu, which pins and marks done", () => {
    const acts = actions();
    renderList({ actions: acts });
    fireEvent.contextMenu(rowOf("today"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Pin to the top/ }));
    expect(acts.pin).toHaveBeenCalledWith("today", true);

    fireEvent.contextMenu(rowOf("pinned"));
    expect(screen.getByRole("menuitem", { name: /Unpin/ })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: /Mark as done/ }));
    expect(acts.archive).toHaveBeenCalledWith("pinned", true);
  });

  it("the menu offers Snooze when the page can snooze", () => {
    const snooze = vi.fn<NonNullable<ThreadRowActions["snooze"]>>();
    renderList({ actions: { ...actions(), snooze } });
    fireEvent.contextMenu(rowOf("today"));
    expect(screen.getByRole("menuitem", { name: /Snooze/ })).toBeVisible();
  });

  it("the menu marks a thread unread and asks to delete it from Harbor", () => {
    const markUnread = vi.fn<NonNullable<ThreadRowActions["markUnread"]>>();
    const remove = vi.fn<NonNullable<ThreadRowActions["remove"]>>();
    renderList({ actions: { ...actions(), markUnread, remove } });
    fireEvent.contextMenu(rowOf("pinned"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Mark as unread/ }));
    expect(markUnread).toHaveBeenCalledWith("pinned", true);
    fireEvent.contextMenu(rowOf("pinned"));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Delete from Harbor/ }),
    );
    expect(remove).toHaveBeenCalledWith("pinned");
  });

  it("a thread marked unread shows the dot, and its menu leaves Mark as unread out", () => {
    renderList({
      actions: { ...actions(), markUnread: vi.fn() },
      markedUnread: new Set(["pinned", "today"]),
    });
    // The open thread never shows the dot; the other one does.
    expect(rowOf("pinned")).toHaveTextContent("New since you last looked.");
    expect(rowOf("today")).not.toHaveTextContent("New since you last looked.");
    fireEvent.contextMenu(rowOf("pinned"));
    expect(
      screen.queryByRole("menuitem", { name: /Mark as unread/ }),
    ).not.toBeInTheDocument();
  });

  it("renames from a double click: Enter keeps the name, Escape leaves it", () => {
    const acts = actions();
    renderList({ actions: acts });
    fireEvent.doubleClick(rowOf("today"));
    const field = screen.getByRole("textbox", { name: "Thread name" });
    expect(field).toHaveValue("words of today");
    fireEvent.change(field, { target: { value: "Login bug" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(acts.rename).toHaveBeenCalledWith("today", "Login bug");
    expect(
      screen.queryByRole("textbox", { name: "Thread name" }),
    ).not.toBeInTheDocument();

    fireEvent.doubleClick(rowOf("today"));
    const again = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(again, { target: { value: "Something else" } });
    fireEvent.keyDown(again, { key: "Escape" });
    expect(acts.rename).toHaveBeenCalledOnce();
  });

  it("an emptied name, or its own words again, gives back its own name", () => {
    const acts = actions();
    renderList({ actions: acts, names: { today: "Login bug" } });
    fireEvent.doubleClick(rowOf("today"));
    const field = screen.getByRole("textbox", { name: "Thread name" });
    fireEvent.change(field, { target: { value: "words of today" } });
    fireEvent.blur(field);
    expect(acts.rename).toHaveBeenCalledWith("today", "");
  });

  it("N on the page renames the open thread only", () => {
    const acts = actions();
    renderList({ actions: acts });
    fireEvent(window, new CustomEvent(RENAME_EVENT, { detail: "pinned" }));
    expect(
      screen.queryByRole("textbox", { name: "Thread name" }),
    ).not.toBeInTheDocument();
    fireEvent(window, new CustomEvent(RENAME_EVENT, { detail: "today" }));
    expect(screen.getByRole("textbox", { name: "Thread name" })).toHaveValue(
      "words of today",
    );
  });

  it("folds the done chats at the foot, and the toggle opens them", () => {
    const onDoneOpen = vi.fn();
    const done = thread("finished-work", { at: "2026-12-09T09:00:00.000Z" });
    const { rerender } = renderList({
      actions: actions(),
      done: [done],
      onDoneOpen,
    });
    const toggle = screen.getByRole("button", { name: /Done\s*1/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      document.querySelector('[data-thread-id="finished-work"]'),
    ).toBeNull();
    fireEvent.click(toggle);
    expect(onDoneOpen).toHaveBeenCalledWith(true);

    const acts = actions();
    rerender(
      <ThreadList
        threads={THREADS}
        total={THREADS.length}
        openId="today"
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={NOW}
        actions={acts}
        done={[done]}
        doneOpen
        onDoneOpen={onDoneOpen}
      />,
    );
    expect(screen.getByRole("button", { name: /Done\s*1/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    fireEvent.contextMenu(rowOf("finished-work"));
    expect(
      screen.queryByRole("menuitem", { name: /Pin/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /Move out of Done/ }));
    expect(acts.archive).toHaveBeenCalledWith("finished-work", false);
  });

  it("shows the Done section even when every chat is done", () => {
    renderList({
      threads: [],
      done: [thread("finished-work")],
      onDoneOpen: vi.fn(),
    });
    expect(screen.getByRole("button", { name: /Done\s*1/ })).toBeVisible();
    expect(
      screen.queryByText("Your agent chats land here."),
    ).not.toBeInTheDocument();
  });

  it("hides the Done line when nothing is done", () => {
    renderList({ actions: actions(), onDoneOpen: vi.fn() });
    expect(
      screen.queryByRole("button", { name: /^Done/ }),
    ).not.toBeInTheDocument();
  });

  it("leads with Needs you, with a quiet mark for each reason", () => {
    const waiting = thread("waiting-one");
    const failed = thread("failed-one");
    const finished = thread("finished-one");
    renderList({
      threads: [waiting, failed, finished, PINNED, TODAY],
      needsYou: new Map([
        ["waiting-one", "waiting"],
        ["failed-one", "failed"],
        ["finished-one", "finished"],
      ]),
    });
    const headings = screen
      .getAllByRole("heading")
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["Needs you3", "Pinned1", "harbor-cloud"]);
    expect(rowOf("failed-one")).toHaveTextContent("Failed");
    expect(rowOf("finished-one")).toHaveTextContent(
      "New since you last looked.",
    );
    expect(rowOf("failed-one")).not.toHaveTextContent(
      "New since you last looked.",
    );
  });
});

describe("the list from the keyboard", () => {
  it("is one Tab stop, the open chat's row, and the arrows walk the rest", () => {
    renderList({ actions: actions() });
    expect(rowOf("today").tabIndex).toBe(0);
    expect(rowOf("pinned").tabIndex).toBe(-1);
    // The row's "..." is out of the Tab order: the row opens it from the keys.
    for (const menu of screen.getAllByRole("button", {
      name: "Thread actions",
    })) {
      expect(menu.tabIndex).toBe(-1);
    }
    rowOf("pinned").focus();
    fireEvent.keyDown(rowOf("pinned"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowOf("today"));
    fireEvent.keyDown(rowOf("today"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(rowOf("pinned"));
  });

  it("makes the first row the stop when no chat in the list is open", () => {
    renderList({ openId: null });
    expect(rowOf("pinned").tabIndex).toBe(0);
    expect(rowOf("today").tabIndex).toBe(-1);
  });
});
