import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AgentThread, ThreadStep } from "./model";
import { BackgroundWork, ReplyWithSteps, replySegments } from "./reply-steps";
import { backgroundTitle, ThreadList } from "./thread-list";

/** A finished reply's words and the tools between them, as `harbor thread --json` places them. */
function reply(
  pieces: readonly (string | { name: string; detail?: string })[],
): {
  text: string;
  steps: ThreadStep[];
} {
  let text = "";
  const steps: ThreadStep[] = [];
  for (const piece of pieces) {
    if (typeof piece === "string") {
      text = text === "" ? piece : `${text}\n\n${piece}`;
    } else {
      steps.push({
        name: piece.name,
        detail: piece.detail ?? "",
        offset: text.length,
      });
    }
  }
  return { text, steps };
}

describe("a finished reply's segments", () => {
  it("cuts the words where the tools came, tools in a row together", () => {
    const { text, steps } = reply([
      { name: "mcp__tracker__next_items" },
      "Pulling the five items.",
      { name: "Bash", detail: "git worktree add ../wt" },
      { name: "Read", detail: "a.md" },
      "Both edits are done.",
      "Merged.",
      { name: "Bash", detail: "git worktree remove ../wt" },
    ]);
    expect(replySegments(text, steps)).toEqual([
      {
        kind: "tools",
        steps: [{ index: 0, name: "mcp__tracker__next_items", detail: "" }],
      },
      { kind: "text", text: "Pulling the five items." },
      {
        kind: "tools",
        steps: [
          { index: 1, name: "Bash", detail: "git worktree add ../wt" },
          { index: 2, name: "Read", detail: "a.md" },
        ],
      },
      { kind: "text", text: "Both edits are done.\n\nMerged." },
      {
        kind: "tools",
        steps: [
          { index: 3, name: "Bash", detail: "git worktree remove ../wt" },
        ],
      },
    ]);
  });

  it("leaves out a save to Harbor and an offset past the words", () => {
    expect(
      replySegments("Saved.", [
        { name: "mcp__harbor__harbor_record_learning", detail: "", offset: 0 },
        { name: "Bash", detail: "ls", offset: 99 },
      ]),
    ).toEqual([
      { kind: "text", text: "Saved." },
      { kind: "tools", steps: [{ index: 1, name: "Bash", detail: "ls" }] },
    ]);
    expect(replySegments("Only words.")).toEqual([
      { kind: "text", text: "Only words." },
    ]);
  });
});

describe("a finished reply with its tools", () => {
  it("draws its tools between its paragraphs, a long run folded into one line", () => {
    const { text, steps } = reply([
      "Pulling the fixes.",
      { name: "Bash", detail: "git pull" },
      { name: "Bash", detail: "npm test" },
      { name: "Bash", detail: "gh pr create" },
      { name: "Agent", detail: "Check the links" },
      "PR #12 is open.",
      { name: "WebFetch", detail: "https://example.com/a" },
      "Merged.",
    ]);
    render(<ReplyWithSteps text={text} steps={steps} />);
    const fold = screen.getByRole("button", {
      name: "Ran 3 commands, ran 1 agent",
    });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Pulling the fixes.")).toBeInTheDocument();
    expect(screen.getByText("PR #12 is open.")).toBeInTheDocument();
    expect(screen.getByText("Merged.")).toBeInTheDocument();
    // A short run shows its line at once.
    expect(screen.getByText("https://example.com/a")).toBeInTheDocument();
    // The words come in the order they were said, the tools between.
    const body = document.body.textContent ?? "";
    expect(body.indexOf("Pulling the fixes.")).toBeLessThan(
      body.indexOf("Ran 3 commands"),
    );
    expect(body.indexOf("Ran 3 commands")).toBeLessThan(
      body.indexOf("PR #12 is open."),
    );
    fireEvent.click(fold);
    expect(screen.getByText("gh pr create")).toBeInTheDocument();
  });
});

describe("work left running in the background", () => {
  it("says what runs, a watch by what it watches and a command as typed", () => {
    render(
      <BackgroundWork
        tasks={[
          {
            id: "b1",
            tool: "Bash",
            what: "gh pr checks 289 --watch",
            since: null,
          },
          { id: "m1", tool: "Monitor", what: "Deploy logs", since: null },
        ]}
      />,
    );
    const lines = screen.getByRole("status");
    expect(lines).toHaveTextContent(
      "Running in the background:gh pr checks 289 --watch",
    );
    expect(lines).toHaveTextContent("Watching in the background:Deploy logs");
  });

  it("draws nothing when nothing runs", () => {
    const { container } = render(<BackgroundWork tasks={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("marks the chat's row in the list", () => {
    const row = (id: string, background?: number): AgentThread => ({
      id,
      vendor: "claude",
      originUrl: null,
      repo: "shop",
      branch: "main",
      cwd: "/work/shop",
      at: "2026-12-10T11:10:00.000Z",
      prompts: [{ text: `words of ${id}`, at: "2026-12-10T11:00:00.000Z" }],
      reply: null,
      delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
      title: `words of ${id}`,
      ...(background ? { background } : {}),
    });
    render(
      <ThreadList
        threads={[row("watching", 1), row("quiet")]}
        total={2}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={new Date("2026-12-10T12:00:00.000Z")}
      />,
    );
    const marks = document.querySelectorAll("[data-background-mark]");
    expect(marks).toHaveLength(1);
    expect(
      marks[0]?.closest("[data-thread-id]")?.getAttribute("data-thread-id"),
    ).toBe("watching");
    expect(marks[0]).toHaveAttribute("title", backgroundTitle(1));
    expect(backgroundTitle(2)).toBe("2 tasks still running in the background");
  });
});
