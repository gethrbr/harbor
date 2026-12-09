// The rule panel on its own: a form. Its words in a box to type in, one
// bordered block of facts (From moves it), "Who gets it" with "Give to
// <agent>" for an agent that doesn't have it, a footer that removes on the
// left and saves on the right, and none of the old words ("Its own note")
// nobody understood.
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, type Mock, vi } from "vitest";

import type { AgentId, KnowledgeItemView } from "@/lib/api/knowledge-contract";

import {
  placeName,
  RuleImage,
  RulePanel,
  type RuleActions,
} from "./rule-panel";
import { renderAt } from "./test-kit";

const SHOP = "/Users/dev/shop-web";

function rule(over: Partial<KnowledgeItemView> = {}): KnowledgeItemView {
  return {
    id: "vitest",
    text: "Tests run on vitest, never jest",
    source: { kind: "claude-md", path: `${SHOP}/CLAUDE.md`, line: 4 },
    repoId: "shop-web",
    loadedBy: ["claude"],
    heading: "Testing",
    writtenAt: null,
    topic: "Testing",
    usedCount: null,
    brokenCount: 0,
    ...over,
  };
}

type MockActions = { [K in keyof RuleActions]: Mock<RuleActions[K]> };

function actions(): MockActions {
  return {
    share: vi.fn<RuleActions["share"]>(),
    remove: vi.fn<RuleActions["remove"]>(),
    move: vi.fn<RuleActions["move"]>(),
    give: vi.fn<RuleActions["give"]>(),
  };
}

function show(
  item: KnowledgeItemView,
  on: RuleActions,
  {
    agents = ["claude", "codex"],
    items = [item],
  }: { agents?: AgentId[]; items?: KnowledgeItemView[] } = {},
): void {
  renderAt("/", [
    {
      path: "/",
      element: (
        <aside className="grid grid-rows-[44px_minmax(0,1fr)_auto]">
          <RulePanel
            item={item}
            places={[item]}
            items={items}
            findings={[]}
            history={[]}
            flag={null}
            solo={agents.length < 2}
            agents={agents}
            repoNames={new Map([["shop-web", "shop-web"]])}
            editRequest={0}
            busy={false}
            actions={on}
            onSelect={vi.fn()}
            linked={[]}
          />
        </aside>
      ),
    },
  ]);
}

describe("RulePanel", () => {
  it("says where it is written: the file and line, when it changed, its cost, and in a browser the path to copy", () => {
    show(rule({ writtenAt: "2026-11-02T10:00:00.000Z" }), actions());
    const where = screen.getByRole("region", { name: "Where it is written" });
    expect(within(where).getByText("File").nextSibling).toHaveTextContent(
      /shop-web\/CLAUDE\.md:4$/,
    );
    expect(within(where).getByText("Changed")).toBeInTheDocument();
    expect(within(where).getByText("Cost").nextSibling).toHaveTextContent(
      "6 words in every message",
    );
    // No Harbor app here: it cannot open the file, so the path is to copy.
    expect(
      within(where).getByRole("button", { name: "Copy the path" }),
    ).toBeInTheDocument();
  });

  it("draws one divider between sections, never two in a row, and no Given to row", () => {
    for (const agents of [["claude"], ["claude", "codex"]] as AgentId[][]) {
      show(rule(), actions(), { agents });
      const props = document.querySelector("dl");
      expect(props?.className).not.toMatch(/border-(y|b)\b/);
      const parts = [...(props?.parentElement?.children ?? [])];
      // Each section draws the one rule over itself (`PaneSection`), so no
      // part draws one under itself and no separate divider stands between.
      const sections = parts.filter((el) => el.tagName === "SECTION");
      expect(sections.length).toBeGreaterThan(0);
      for (const section of sections) {
        expect(section.className).toMatch(/\bborder-t\b/);
      }
      for (const part of parts) {
        expect(part.className).not.toMatch(/border-(y|b)\b/);
        expect(part.getAttribute("data-orientation")).toBeNull();
      }
      expect(screen.queryByText("Given to")).toBeNull();
      document.body.innerHTML = "";
    }
  });

  it("heads the panel with the CLI's id and the kind as a pill, then From and Applies", () => {
    const item = rule();
    show(item, actions());
    // The landing mock's head: "#<last six of the id>", then the kind.
    expect(screen.getByText(`#${item.id.slice(-6)}`)).toBeInTheDocument();
    expect(screen.getByText("Rule")).toHaveClass("rounded-full");
    // The props say where it is written and where it applies.
    expect(screen.getByText("From").nextSibling).toHaveTextContent("CLAUDE.md");
    expect(screen.getByText("Applies").nextSibling).toHaveTextContent(
      "shop-web",
    );
  });

  it("a rule for every project says All projects; a memory says Memory", () => {
    show(
      rule({
        source: {
          kind: "claude-memory",
          path: "/Users/dev/.claude/memory/a.md",
          line: null,
        },
        repoId: null,
      }),
      actions(),
    );
    expect(screen.getByText("Memory")).toBeInTheDocument();
    expect(screen.getByText("All projects")).toBeInTheDocument();
  });

  // Fresh-eyes F1: this pane said "Only its agent reads this" beside "Claude
  // Code: Doesn't get it", "Applies: All projects", and "You wrote it".
  it("a Claude note of a folder that isn't a project says so, in one story", () => {
    show(
      rule({
        source: {
          kind: "claude-memory",
          path: "/Users/dev/.claude/projects/-Users-dev-landifire/memory/a.md",
          line: 1,
        },
        repoId: null,
        loadedBy: [],
        addedAt: "2026-11-03T13:20:22.684Z",
      }),
      actions(),
    );
    expect(screen.getByText("Applies").nextSibling).toHaveTextContent(
      "landifire, not a project",
    );
    const who = screen.getByRole("region", { name: "Who gets it" });
    expect(who).toHaveTextContent(
      "No agent reads this in your projects. Claude Code reads it only when it runs in landifire.",
    );
    expect(who).not.toHaveTextContent(/Only its agent/);
    expect(who).toHaveTextContent("Claude CodeOnly in landifire");
    expect(
      within(who).queryByRole("button", { name: "Give to Claude Code" }),
    ).toBeNull();
    expect(
      within(who).getByRole("button", { name: "Give to Codex" }),
    ).toBeInTheDocument();
    // The terminal's give names an agent that misses it, never Claude Code.
    expect(who).toHaveTextContent("harbor memory give vitest to codex");
    expect(who).not.toHaveTextContent("to claude");
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(activity).toHaveTextContent("Claude Code saved it in its memory");
    expect(activity).not.toHaveTextContent(/You wrote it/);
  });

  it("an agent that doesn't have it gets Give to Codex, which starts the give", () => {
    const on = actions();
    const item = rule();
    show(item, on);
    const who = screen.getByRole("region", { name: "Who gets it" });
    expect(who).toHaveTextContent("Claude CodeGets it");
    // The agent that misses it shows only its Give: the button says it all.
    expect(who).toHaveTextContent("CodexGive");
    expect(who).not.toHaveTextContent("Doesn't get it");
    // Give to every agent sits in the section's heading, not under the list.
    const everyAgent = within(who).getByRole("button", {
      name: "Give to every agent",
    });
    expect(everyAgent.closest("ul")).toBeNull();
    expect(
      everyAgent.compareDocumentPosition(within(who).getByRole("list")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(everyAgent).not.toHaveClass("w-full");
    fireEvent.click(within(who).getByRole("button", { name: "Give to Codex" }));
    expect(on.give).toHaveBeenCalledWith(item, "codex");
  });

  it("never says Its own note, not even for a note another agent lacks", () => {
    show(
      rule({
        source: {
          kind: "claude-memory",
          path: "/Users/dev/.claude/memory/a.md",
          line: null,
        },
      }),
      actions(),
    );
    expect(screen.queryByText(/Its own note/)).toBeNull();
    const who = screen.getByRole("region", { name: "Who gets it" });
    // An agent that lacks the note shows only its Give.
    expect(who).not.toHaveTextContent("Doesn't get it");
    expect(
      within(who).getByRole("button", { name: "Give to Codex" }),
    ).toHaveTextContent(/^Give$/);
  });

  it("the words are a box to type in: Cancel and Save changes show only once they differ, and Remove stays", () => {
    const item = rule();
    show(item, actions());
    const box = screen.getByRole("textbox", { name: /words/ });
    expect(box).toHaveValue(item.text);
    // No Edit step, and nothing to save yet.
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.change(box, { target: { value: "Tests run on vitest only" } });
    // The one filled button is Save changes, at the footer's right end,
    // after Remove.
    const save = screen.getByRole("button", { name: "Save changes" });
    const remove = screen.getByRole("button", {
      name: /Remove from CLAUDE\.md/,
    });
    expect(
      remove.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Words with only spaces around them are the same words.
    fireEvent.change(box, { target: { value: `  ${item.text}  ` } });
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    fireEvent.change(box, { target: { value: "Tests run on vitest only" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(box).toHaveValue(item.text);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("Escape in the box puts the saved words back before it leaves the box", () => {
    const item = rule();
    show(item, actions());
    const box = screen.getByRole("textbox", { name: /words/ });
    box.focus();
    fireEvent.change(box, { target: { value: "Something else" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box).toHaveValue(item.text);
    expect(box).toHaveFocus();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box).not.toHaveFocus();
  });

  it("a skill's words are read only: no box, and no Save changes", () => {
    show(
      rule({
        text: "deploy: ships the app",
        source: {
          kind: "skill",
          path: `${SHOP}/skills/deploy/SKILL.md`,
          line: null,
        },
      }),
      actions(),
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Deploy: ships the app")).toBeInTheDocument();
    expect(
      screen.getByText("A skill is a whole folder; change it there."),
    ).toBeInTheDocument();
  });

  it("never loads an image a rule points at, and shows its alt text instead", () => {
    show(
      rule({
        text: "deploy: ships the app\n\n![build status](https://someone.example/pixel.png)\n\n![](https://someone.example/x.png)",
        source: {
          kind: "skill",
          path: `${SHOP}/skills/deploy/SKILL.md`,
          line: null,
        },
      }),
      actions(),
    );
    expect(document.body.querySelector("img")).toBeNull();
    expect(document.body.innerHTML).not.toContain("someone.example");
    expect(document.body.textContent).toContain("build status");
  });

  it("an image that still reaches the markdown renders as its alt text, never an img", () => {
    renderAt("/", [
      {
        path: "/",
        element: (
          <>
            <RuleImage alt="build status" />
            <RuleImage alt="  " />
          </>
        ),
      },
    ]);
    expect(document.body.querySelector("img")).toBeNull();
    expect(screen.getByText("[build status]")).toBeInTheDocument();
  });

  it("the facts are one bordered block of rows, and From is the control that moves it", async () => {
    const on = actions();
    const item = rule();
    show(item, on);
    const block = screen.getByText("From").closest("dl");
    expect(block).toHaveClass("rounded-lg", "border", "border-border");
    for (const row of block?.children ?? []) {
      expect(row).toHaveClass("h-9");
    }
    // No Move button in the footer: the From row's value opens the places.
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
    const move = screen.getByRole("button", { name: "Move from CLAUDE.md" });
    expect(block).toContainElement(move);
    expect(move).toHaveTextContent("CLAUDE.md");
    fireEvent.pointerDown(move, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Harbor/ }));
    expect(on.move).toHaveBeenCalledWith(item, {
      kind: "harbor",
      repoId: "shop-web",
    });
  });

  it("a note has nowhere to move, so From is plain words", () => {
    show(
      rule({
        source: {
          kind: "claude-memory",
          path: "/Users/dev/notes/memory/a.md",
          line: null,
        },
      }),
      actions(),
    );
    expect(screen.queryByRole("button", { name: /^Move from/ })).toBeNull();
    expect(screen.getByText("From").nextSibling).toHaveTextContent(
      "Claude's memory",
    );
  });

  it("Remove is a calm grey button that asks first, through the screen's confirm", () => {
    const on = actions();
    const item = rule();
    show(item, on);
    const remove = screen.getByRole("button", {
      name: /Remove from CLAUDE\.md/,
    });
    // As Linear does it: grey, never red; its word says what it does.
    expect(remove).toHaveClass("bg-secondary");
    expect(remove).not.toHaveClass("text-destructive");
    fireEvent.click(remove);
    expect(on.remove).toHaveBeenCalledWith([item]);
  });
});

describe("placeName", () => {
  it("names a file every project reads by its real path, not by its kind", () => {
    // OpenCode's global AGENTS.md is the same kind as Codex's, in another
    // folder: the walk on 2026-12-09 showed it as "~/.codex/AGENTS.md".
    const global = (path: string): KnowledgeItemView =>
      rule({
        source: { kind: "global-agents-md", path, line: 1 },
        repoId: null,
      });
    expect(placeName(global("/Users/dev/.config/opencode/AGENTS.md"))).toBe(
      "~/.config/opencode/AGENTS.md",
    );
    expect(
      placeName(global(["/Users/dev", ".codex", "AGENTS.md"].join("/"))),
    ).toBe(["~", ".codex", "AGENTS.md"].join("/"));
    expect(placeName(rule())).toBe("CLAUDE.md");
  });
});
