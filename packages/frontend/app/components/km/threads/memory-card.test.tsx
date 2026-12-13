import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { FolderMemory, HarborLearning } from "./folder-memory";
import { MemoryCard, type MemoryCardProps, ruleKey } from "./memory-card";
import type { AgentThread, ThreadBlock, ThreadLearning } from "./model";

const NOW = new Date("2026-12-11T15:00:00");

const thread: AgentThread = {
  id: "t1",
  vendor: "codex",
  originUrl: null,
  repo: "harbor-cloud",
  branch: "feat/threads",
  cwd: "/Users/me/harbor",
  at: "2026-12-11T14:00:00",
  prompts: [],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 2 },
};

function learning(over: Partial<ThreadLearning> = {}): ThreadLearning {
  return {
    id: "c1",
    shortId: "lrn_0001",
    text: "Use pnpm, never npm",
    kind: "CONVENTION",
    status: "staged",
    createdAt: "2026-12-11T14:00:00.000Z",
    sessionId: "t1",
    said: null,
    recommendationId: null,
    rule: null,
    messageIndex: 0,
    ...over,
  };
}

const block: ThreadBlock = {
  at: "2026-12-11T14:05:00.000Z",
  outcome: "denied",
  mode: "block",
  via: "command",
  subject: "npm publish",
  ruleId: "r1",
  rule: "never publish from a laptop",
  code: null,
  messageIndex: 0,
};

function memory(lines: string[]): FolderMemory {
  return {
    project: "harbor",
    repoId: "repo1",
    rules: lines.length,
    notes: 0,
    sample: lines.slice(0, 3),
    lines,
  };
}

function show(over: Partial<MemoryCardProps> = {}): void {
  render(
    <MemoryRouter>
      <MemoryCard
        thread={thread}
        learned={[]}
        blocked={[]}
        memory={null}
        elsewhere={[]}
        now={NOW}
        bare
        {...over}
      />
    </MemoryRouter>,
  );
}

function section(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

describe("MemoryCard", () => {
  it("lists what was learned in this chat, with where each stands", () => {
    show({
      learned: [
        learning({
          id: "p1",
          text: "Lists go one per line as bullets",
          kind: "PREFERENCE",
          status: "live",
        }),
        learning(),
      ],
      onUndoLearning: vi.fn(),
    });
    const learned = section("Learned in this chat");
    expect(within(learned).getByText("2")).toBeTruthy();
    expect(
      within(learned).getByText("Your preference, every agent gets it now"),
    ).toBeTruthy();
    expect(within(learned).getByText("Waiting for your review")).toBeTruthy();
    expect(
      within(learned).getAllByRole("button", { name: "Undo" }),
    ).toHaveLength(2);
  });

  it("undoes a learning, and keeps it when Undo was refused", async () => {
    const onUndo = vi
      .fn<(l: ThreadLearning) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    show({ learned: [learning()], onUndoLearning: onUndo });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(onUndo).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Waiting for your review")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText("Undone")).toBeTruthy());
    expect(onUndo).toHaveBeenLastCalledWith(learning());
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("offers no Undo without Harbor to ask", () => {
    show({ learned: [learning()] });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("shows what the guard stopped, and a held call as held", () => {
    show({
      blocked: [
        block,
        {
          ...block,
          outcome: "asked",
          subject: "rm -rf dist",
          rule: "ask first",
        },
      ],
    });
    const stopped = section("Stopped");
    expect(within(stopped).getByText("npm publish").tagName).toBe("CODE");
    expect(
      within(stopped).getByText("Rule: never publish from a laptop"),
    ).toBeTruthy();
    expect(within(stopped).getAllByText("Held for your OK")).toHaveLength(1);
  });

  it("shows three of the agent's rules here, then all of them on ask", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `Rule number ${i + 1}`);
    show({ memory: memory(lines) });
    const rules = section("Codex's rules here");
    expect(within(rules).getByText("12")).toBeTruthy();
    expect(within(rules).getByText("Rule number 3")).toBeTruthy();
    expect(within(rules).queryByText("Rule number 4")).toBeNull();
    fireEvent.click(within(rules).getByRole("button", { name: "Show all 12" }));
    expect(within(rules).getByText("Rule number 12")).toBeTruthy();
    fireEvent.click(within(rules).getByRole("button", { name: "Show fewer" }));
    expect(within(rules).queryByText("Rule number 4")).toBeNull();
  });

  it("leaves out of the folder's rules the ones Rules it got lists, so none shows twice", () => {
    show({
      memory: memory(["Use pnpm, never npm.", "Tabs, not spaces", "One more"]),
      sentRules: new Set([ruleKey("use pnpm,  never npm")]),
    });
    const rules = section("Codex's other rules here");
    expect(within(rules).getByText("2")).toBeTruthy();
    expect(within(rules).queryByText("Use pnpm, never npm.")).toBeNull();
    expect(within(rules).getByText("Tabs, not spaces")).toBeTruthy();
  });

  it("has no Show all when every rule already shows", () => {
    show({ memory: memory(["One rule here", "Another rule"]) });
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });

  it("shows learnings from other chats with when, and opens each on Learnings", () => {
    const elsewhere: HarborLearning[] = [
      {
        id: "item-1",
        text: "- Lists go one per line as bullets\nmore words",
        at: "2026-12-11T09:46:00",
      },
      {
        id: "item 2",
        text: "Tests use a temp HOME",
        at: "2026-12-10T09:46:00",
      },
      { id: "item-3", text: "Ask before prod", at: null },
    ];
    show({ elsewhere });
    const other = section("Learned lately here");
    expect(within(other).getByText("3")).toBeTruthy();
    // A Linear row: the words, then when on the right; the whole row opens it.
    expect(within(other).getByText("9:46 AM")).toBeTruthy();
    expect(within(other).getByText("Yesterday")).toBeTruthy();
    expect(
      within(other).getByText("Lists go one per line as bullets"),
    ).toBeTruthy();
    const links = within(other).getAllByRole("link");
    expect(links).toHaveLength(3);
    expect(links[0]?.getAttribute("title")).toBe(
      "Learned 9:46 AM: - Lists go one per line as bullets\nmore words",
    );
    // No time known: the row says none.
    expect(links[2]?.textContent).toBe("Ask before prod");
    expect(links[0]?.getAttribute("href")).toBe(
      "/knowledge?type=learnings&item=item-1",
    );
    expect(links[1]?.getAttribute("href")).toBe(
      "/knowledge?type=learnings&item=item%202",
    );
  });

  it("says one quiet line when nothing was learned, stopped or brought over", () => {
    show({ memory: memory(["One rule here", "Another rule"]) });
    expect(
      screen.getByText(
        "Nothing learned or stopped in this chat yet. Codex gets 2 rules here.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Learned in this chat" }),
    ).toBeNull();
    expect(screen.queryByRole("region", { name: "Stopped" })).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Learned lately here" }),
    ).toBeNull();
  });

  it("says nothing about learnings when Harbor could not be asked", () => {
    show({ learned: null });
    expect(screen.getByText("Nothing stopped in this chat yet.")).toBeTruthy();
    expect(screen.queryByText(/learned/i)).toBeNull();
  });

  it("drops the quiet line once anything shows", () => {
    show({ blocked: [block] });
    expect(screen.queryByText(/^Nothing/)).toBeNull();
  });

  it("keeps the thread's facts and leaves out the delivery counts", () => {
    show();
    expect(screen.getByText("harbor-cloud")).toBeTruthy();
    expect(screen.getByText("feat/threads")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByText("Rules with the first prompt")).toBeNull();
    expect(screen.queryByText("Prompts with nothing new")).toBeNull();
  });
});
