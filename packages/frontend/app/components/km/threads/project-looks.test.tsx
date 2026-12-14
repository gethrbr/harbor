import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatHeaderMeta } from "./chat-header-meta";
import type { AgentThread } from "./model";
import {
  PROJECT_LOOKS_KEY,
  readFocus,
  resetProjectLooksForTests,
  writeFocus,
} from "./project-looks";
import { needsYouElsewhere } from "./thread-inbox";
import { listItems, ThreadList } from "./thread-list";

const NOW = new Date("2026-12-14T12:00:00.000Z");

function thread(id: string, overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor-cloud",
    branch: "main",
    cwd: "/Users/me/harbor",
    at: "2026-12-14T11:10:00.000Z",
    prompts: [{ text: `words of ${id}`, at: "2026-12-14T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    title: `words of ${id}`,
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.removeItem(PROJECT_LOOKS_KEY);
  resetProjectLooksForTests();
});

afterEach(() => {
  window.localStorage.removeItem(PROJECT_LOOKS_KEY);
  resetProjectLooksForTests();
});

describe("Focus", () => {
  it("holds the focused project across restarts", () => {
    expect(readFocus()).toBeNull();
    writeFocus("sway");
    resetProjectLooksForTests();
    expect(readFocus()).toBe("sway");
    writeFocus(null);
    resetProjectLooksForTests();
    expect(readFocus()).toBeNull();
  });

  it("counts the other projects' chats that need you, most first", () => {
    const counts = needsYouElsewhere(
      [
        thread("1", { repo: "sway" }),
        thread("2", { repo: "harbor-cloud" }),
        thread("3", { repo: "gtm" }),
        thread("4", { repo: "gtm" }),
        thread("5", { repo: null }),
      ],
      "sway",
    );
    expect(counts).toEqual([
      { repo: "gtm", count: 2 },
      { repo: "harbor-cloud", count: 1 },
    ]);
  });

  it("says when another project needs you, and moves Focus there on a click", () => {
    const onFilter = vi.fn();
    render(
      <ThreadList
        threads={[thread("s", { repo: "sway" })]}
        total={2}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: "sway", agent: null }}
        onFilter={onFilter}
        repos={["sway", "harbor-cloud"]}
        agents={["claude"]}
        now={NOW}
        elsewhere={[{ repo: "harbor-cloud", count: 1 }]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Focus: sway" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /1 needs you/ }));
    expect(onFilter).toHaveBeenCalledWith({
      query: "",
      repo: "harbor-cloud",
      agent: null,
    });
  });
});

describe("the project on screen", () => {
  it("lists each project's chats under its name, each row with its agent's logo and no colour square", () => {
    const { container } = render(
      <ThreadList
        threads={[
          thread("s1", { repo: "sway", at: "2026-12-14T11:50:00.000Z" }),
          thread("h1", {
            repo: "harbor-cloud",
            at: "2026-12-14T11:40:00.000Z",
          }),
          thread("s2", { repo: "sway", at: "2026-12-14T11:30:00.000Z" }),
        ]}
        total={3}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={["sway", "harbor-cloud"]}
        agents={["claude"]}
        now={NOW}
      />,
    );
    const order = [
      ...container.querySelectorAll<HTMLElement>(
        "h3 [aria-expanded], [data-thread-id]",
      ),
    ].map((el) => el.dataset.threadId ?? el.textContent);
    expect(order).toEqual(["sway", "s1", "s2", "harbor-cloud", "h1"]);
    expect(container.querySelector("[data-project-mark]")).toBeNull();
    // Each row leads with its agent's small logo, and nothing else.
    const rows = [
      ...container.querySelectorAll<HTMLElement>("[data-thread-id]"),
    ];
    for (const row of rows) {
      expect(row.querySelector('[title="Claude Code"]')).not.toBeNull();
    }
  });

  it("folds a project on a click, and keeps the open chat's row under it", async () => {
    render(
      <ThreadList
        threads={[
          thread("s1", { repo: "sway" }),
          thread("s2", { repo: "sway" }),
        ]}
        total={2}
        openId="s2"
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={["sway"]}
        agents={["claude"]}
        now={NOW}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^sway/ }));
    // The folded row leaves with its fade.
    await waitFor(() => expect(screen.queryByText("words of s1")).toBeNull());
    expect(screen.getByText("words of s2")).toBeInTheDocument();
  });

  it("starts a new chat in a project's folder from its +", () => {
    const onNewIn = vi.fn();
    render(
      <ThreadList
        threads={[thread("s1", { repo: "sway", cwd: "/Users/me/sway" })]}
        total={1}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={["sway"]}
        agents={["claude"]}
        now={NOW}
        onNewIn={onNewIn}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "New chat in sway" }));
    expect(onNewIn).toHaveBeenCalledWith("/Users/me/sway");
  });

  it("shows a project's three newest chats, the running one besides, and the rest behind Show more", () => {
    const chats = ["1", "2", "3", "4", "5", "6"].map((n, index) =>
      thread(`s${n}`, {
        repo: "sway",
        at: `2026-12-14T11:${String(50 - index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const items = listItems(chats, NOW, undefined, undefined, {
      running: new Set(["s5"]),
    });
    expect(
      items.map((item) =>
        item.kind === "thread"
          ? item.thread.id
          : item.kind === "more"
            ? `more ${item.hidden}`
            : item.kind,
      ),
    ).toEqual(["project", "s1", "s2", "s3", "s5", "more 2"]);
    const all = listItems(chats, NOW, undefined, undefined, {
      expanded: new Set(["sway"]),
    });
    expect(all.filter((item) => item.kind === "thread")).toHaveLength(6);
    expect(all.at(-1)).toEqual(
      expect.objectContaining({ kind: "more", expanded: true }),
    );
  });

  it("starts a project quiet for a week folded, with its count", () => {
    const items = listItems(
      [thread("old", { repo: "gtm", at: "2026-12-01T10:00:00.000Z" })],
      NOW,
    );
    expect(items).toEqual([
      expect.objectContaining({
        kind: "project",
        label: "gtm",
        count: 1,
        folded: true,
      }),
    ]);
  });

  it("keeps the projects' order while held, a new project first", () => {
    const chats = [
      thread("h", { repo: "harbor-cloud", at: "2026-12-14T11:50:00.000Z" }),
      thread("s", { repo: "sway", at: "2026-12-14T11:40:00.000Z" }),
      thread("g", { repo: "gtm", at: "2026-12-14T11:30:00.000Z" }),
    ];
    const items = listItems(chats, NOW, undefined, undefined, {
      order: ["sway", "harbor-cloud"],
    });
    expect(
      items.flatMap((item) => (item.kind === "project" ? [item.label] : [])),
    ).toEqual(["gtm", "sway", "harbor-cloud"]);
  });

  it("names the project on a row under Needs you", () => {
    const items = listItems(
      [thread("n", { repo: "sway" })],
      NOW,
      undefined,
      new Map([["n", "finished"]]),
    );
    expect(items).toEqual([
      expect.objectContaining({ kind: "day", label: "Needs you" }),
      expect.objectContaining({ kind: "thread", named: true }),
    ]);
  });

  it("names the chat's project in the header", () => {
    const { container } = render(
      <ChatHeaderMeta
        agentId="claude"
        name="Traffic check"
        branch={null}
        tally={null}
        project="sway"
      />,
    );
    expect(
      container.querySelector('[data-header-part="project"]')?.textContent,
    ).toContain("sway");
  });
});
