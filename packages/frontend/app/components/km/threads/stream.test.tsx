import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AgentLogo } from "../agent-logo";
import { ChatAgentMessage, ChatToolLine, ChatTyping } from "./chat-parts";
import type { ChatLine } from "./model";
import { ReplyWithSteps } from "./reply-steps";
import { StreamingMarkdown, ToolGroup } from "./stream";
import {
  AGENT_REPLY,
  arrivedFrom,
  beforeLive,
  editableText,
  handedOver,
  LiveAnswer,
} from "./thread-view";
import { type LiveRun, STEER_NOTE, steeredWords } from "./use-thread-run";

const steps = (names: string[]) =>
  names.map((name, index) => ({ index, name, detail: `thing ${index}` }));

describe("the working line", () => {
  it("says what the agent is doing, with a clock", () => {
    render(
      <ChatTyping
        agent="Claude Code"
        label="Running npm test"
        since={new Date(Date.now() - 12_000).toISOString()}
      />,
    );
    expect(
      screen.getByRole("status", {
        name: "Claude Code is working: Running npm test",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("0:12")).toBeInTheDocument();
  });

  it("says Thinking when it has no label", () => {
    render(<ChatTyping agent="Codex" />);
    expect(
      screen.getByRole("status", { name: "Codex is working: Thinking" }),
    ).toBeInTheDocument();
  });

  it("shows Antigravity's own mark, not Harbor's, by id or by name", () => {
    // The path, not the whole svg: each drawing gets its own gradient id.
    const shape = (root: ParentNode): string | null | undefined =>
      root.querySelector("svg path")?.getAttribute("d");
    const mark = shape(render(<AgentLogo id="antigravity" />).container);
    expect(mark).toBeTruthy();
    for (const typing of [
      <ChatTyping key="id" agent="Antigravity" agentId="antigravity" />,
      <ChatTyping key="name" agent="Antigravity" />,
    ]) {
      const { container, unmount } = render(typing);
      expect(shape(container.querySelector('[role="status"]')!)).toBe(mark);
      unmount();
    }
  });
});

describe("a tool line", () => {
  it("ticks a done tool and spins the running one", () => {
    const { rerender } = render(<ChatToolLine name="Bash" detail="npm test" />);
    expect(screen.getByText("Ran")).toBeInTheDocument();
    expect(screen.getByLabelText("Done")).toBeInTheDocument();
    rerender(<ChatToolLine name="Bash" detail="npm test" state="running" />);
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByLabelText("Running")).toBeInTheDocument();
  });
});

describe("a run of tools", () => {
  it("shows a short run line by line", () => {
    render(<ToolGroup steps={steps(["Read", "Grep"])} />);
    expect(screen.getAllByLabelText("Done")).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("folds a long run under its count, and opens it on a click", () => {
    render(
      <ToolGroup steps={steps(["Bash", "Bash", "Bash", "Bash", "Bash"])} />,
    );
    const fold = screen.getByRole("button", { name: "Ran 5 commands" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("Done")).toBeNull();
    fireEvent.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByLabelText("Done")).toHaveLength(5);
  });

  it("counts the running tool but leaves it to the working line", () => {
    const run = steps(["Read", "Bash"]);
    render(<ToolGroup steps={run} running={run[1]} />);
    expect(screen.getAllByLabelText("Done")).toHaveLength(1);
    expect(screen.queryByText("Ran")).toBeNull();
  });
});

describe("words streaming in", () => {
  it("draws each word on its own and a caret after the last", () => {
    const { container } = render(
      <StreamingMarkdown text="Found the bug." caret />,
    );
    expect(container.querySelectorAll(".stream-word")).toHaveLength(3);
    const caret = container.querySelector(".stream-caret");
    expect(caret?.parentElement?.tagName).toBe("P");
  });

  it("keeps code whole and drops the caret when done", () => {
    const { container } = render(
      <StreamingMarkdown text={"Run `npm test` now"} caret={false} />,
    );
    expect(container.querySelector("code")?.textContent).toBe("npm test");
    expect(container.querySelector(".stream-caret")).toBeNull();
  });

  it("lands a new chunk's words one after another, not the words already shown", () => {
    const at = (word: Element): string =>
      (word as HTMLElement).style.getPropertyValue("--word-at");
    const { container, rerender } = render(
      <StreamingMarkdown text="Found the" caret />,
    );
    rerender(<StreamingMarkdown text="Found the bug in the list" caret />);
    const words = [...container.querySelectorAll(".stream-word")];
    expect(words.map((word) => word.textContent)).toEqual([
      "Found",
      "the",
      "bug",
      "in",
      "the",
      "list",
    ]);
    expect(words.map(at)).toEqual(["", "", "", "1", "2", "3"]);
  });
});

const run = (over: Partial<LiveRun>): LiveRun => ({
  prompt: "fix the list",
  sentAt: new Date().toISOString(),
  parts: [],
  running: true,
  error: null,
  ...over,
});

describe("a live answer", () => {
  it("says what it is doing from the latest tool", () => {
    render(
      <LiveAnswer
        agent="Claude Code"
        run={run({
          parts: [
            { kind: "tool", name: "Read", detail: "/a/b/thread-view.tsx" },
            { kind: "tool", name: "Bash", detail: "npm test" },
          ],
        })}
      />,
    );
    expect(
      screen.getByRole("status", {
        name: "Claude Code is working: Running npm test",
      }),
    ).toBeInTheDocument();
  });

  it("grows its words in place, and keeps them when the whole message takes over", () => {
    const at = run({});
    const { container, rerender } = render(
      <LiveAnswer
        agent="Claude Code"
        run={{
          ...at,
          parts: [{ kind: "text", text: "Found", growing: "m:0" }],
        }}
      />,
    );
    const first = container.querySelector(".stream-word");
    expect(first?.textContent).toBe("Found");
    rerender(
      <LiveAnswer
        agent="Claude Code"
        run={{
          ...at,
          parts: [{ kind: "text", text: "Found the bug.", growing: "m:0" }],
        }}
      />,
    );
    expect(container.querySelectorAll(".stream-word")).toHaveLength(3);
    // The word already drawn is the same element: only new words mount.
    expect(container.querySelector(".stream-word")).toBe(first);
    expect(container.querySelector(".stream-caret")).not.toBeNull();
    rerender(
      <LiveAnswer
        agent="Claude Code"
        run={{ ...at, parts: [{ kind: "text", text: "Found the bug." }] }}
      />,
    );
    expect(container.querySelector(".stream-word")).toBe(first);
    expect(container.textContent?.match(/Found the bug\./g)).toHaveLength(1);
  });

  it("drops the working line once it is done", () => {
    render(
      <LiveAnswer
        agent="Claude Code"
        run={run({ running: false, parts: [{ kind: "text", text: "Done." }] })}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
  });
});

/** The classes from a reply's bubble up to its message box: what sets where it sits. */
function bubbleFrames(root: HTMLElement): string[][] {
  return [...root.querySelectorAll(".bg-secondary")].map((bubble) => {
    const frames: string[] = [];
    for (
      let el: HTMLElement | null = bubble.parentElement;
      el && el !== root;
      el = el.parentElement
    ) {
      if (el.className) frames.push(el.className);
      if (el.className.includes("group/message")) break;
    }
    return frames;
  });
}

describe("a live answer handing over to the chat read back", () => {
  const parts: LiveRun["parts"] = [
    { kind: "text", text: "Looking." },
    { kind: "tool", name: "Bash", detail: "npm test" },
    { kind: "text", text: "All green." },
  ];

  it("is drawn the way the read reply is, actions and all, once it ends", () => {
    const live = render(
      <LiveAnswer agent="Claude Code" run={run({ running: false, parts })} />,
    );
    const read = render(
      <ChatAgentMessage text={"Looking.\n\nAll green."} at={null} latest>
        <ReplyWithSteps
          text={"Looking.\n\nAll green."}
          steps={[{ name: "Bash", detail: "npm test", offset: 9 }]}
          className={AGENT_REPLY}
        />
      </ChatAgentMessage>,
    );
    expect(bubbleFrames(live.container)).toEqual(bubbleFrames(read.container));
    expect(
      live.container.querySelectorAll("[data-reply-actions]"),
    ).toHaveLength(1);
  });

  it("has no actions while it is still coming in", () => {
    const { container } = render(
      <LiveAnswer agent="Claude Code" run={run({ parts })} />,
    );
    expect(container.querySelector("[data-reply-actions]")).toBeNull();
  });
});

describe("which lines just arrived", () => {
  it("animates nothing on the first draw", () => {
    expect(arrivedFrom(null, ["a", "b"])).toBeNull();
  });

  it("finds lines added at the foot", () => {
    expect(
      arrivedFrom(["date 1", "user 1"], ["date 1", "user 1", "agent 2"]),
    ).toBe(2);
  });

  it("animates nothing when the transcript replaces Harbor's short copy", () => {
    expect(
      arrivedFrom(
        ["date 9", "user 9"],
        ["date 1", "user 1", "date 9", "user 9"],
      ),
    ).toBeNull();
  });

  it("animates nothing when a chat opened empty is read in full (switching chats)", () => {
    expect(
      arrivedFrom([], ["date 1", "user 1", "agent 1", "user 2"]),
    ).toBeNull();
  });

  it("still lets a new chat's first line arrive", () => {
    expect(arrivedFrom([], ["user 1"])).toBe(0);
  });
});

describe("the live answer handing over", () => {
  const SENT = "2026-12-14T10:05:00.000Z";
  const said = (
    role: "user" | "agent",
    text: string,
    at: string | null = null,
    steered = false,
  ): ChatLine =>
    ({
      kind: "message",
      message: { role, text, at, ...(steered ? { steered } : {}) },
    }) as ChatLine;

  it("steps aside once the chat as read holds the words sent and a reply", () => {
    const lines = [said("user", "fix the list"), said("agent", "Fixed.")];
    expect(handedOver(run({ running: false }), lines)).toBe(true);
  });

  it("stays while the read holds the words sent but no reply yet", () => {
    const lines = [said("user", "fix the list")];
    expect(handedOver(run({ running: false }), lines)).toBe(false);
  });

  it("stays while it runs or when it failed", () => {
    const lines = [said("user", "fix the list"), said("agent", "Fixed.")];
    expect(handedOver(run({}), lines)).toBe(false);
    expect(handedOver(run({ running: false, error: "no" }), lines)).toBe(false);
  });

  it("does not give way to the reply to the same words sent earlier", () => {
    const lines = [
      said("user", "continue", "2026-12-14T10:00:00.000Z"),
      said("agent", "Step 1", "2026-12-14T10:00:05.000Z"),
    ];
    const again = run({ prompt: "continue", sentAt: SENT, running: false });
    expect(handedOver(again, lines)).toBe(false);
  });

  it("gives way to a compaction stamped after a quiet command was sent", () => {
    const compacted = (at: string): ChatLine =>
      ({
        kind: "event",
        event: { kind: "compacted", at, command: "/compact", said: "" },
      }) as ChatLine;
    const quiet = run({
      prompt: "/compact",
      sentAt: SENT,
      running: false,
      quiet: { doing: "Compacting the chat", done: "Compacted the chat" },
    });
    expect(handedOver(quiet, [compacted("2026-12-14T10:05:30.000Z")])).toBe(
      true,
    );
    expect(handedOver(quiet, [compacted("2026-12-14T09:00:00.000Z")])).toBe(
      false,
    );
  });
});

describe("the chat read again while the live answer shows", () => {
  const said = (
    role: "user" | "agent",
    text: string,
    at: string | null = null,
    steered = false,
  ): ChatLine =>
    ({
      kind: "message",
      message: { role, text, at, ...(steered ? { steered } : {}) },
    }) as ChatLine;
  const lines = [
    said("user", "first"),
    said("agent", "done"),
    said("user", "bring leads"),
    said("agent", "Thinking about it"),
  ];

  it("leaves out the turn the live answer shows", () => {
    expect(beforeLive(lines, run({ prompt: "bring leads " }))).toEqual(
      lines.slice(0, 2),
    );
  });

  it("leaves it out after a stop too, where the live answer says it stopped", () => {
    const stopped = run({
      prompt: "bring leads",
      running: false,
      error: "Stopped.",
    });
    expect(beforeLive(lines, stopped)).toEqual(lines.slice(0, 2));
  });

  it("keeps the whole chat when nothing is live or the turn is not in it yet", () => {
    expect(beforeLive(lines, null)).toBe(lines);
    expect(beforeLive(lines, run({ prompt: "something else" }))).toBe(lines);
  });

  it("keeps the earlier turn sent in the same words", () => {
    const earlier = [
      said("user", "continue", "2026-12-14T10:00:00.000Z"),
      said("agent", "Step 1", "2026-12-14T10:00:05.000Z"),
    ];
    const again = run({
      prompt: "continue",
      sentAt: "2026-12-14T10:05:00.000Z",
    });
    expect(beforeLive(earlier, again)).toBe(earlier);
  });

  it("passes over words sent into the running turn", () => {
    const steered = [
      ...lines,
      said("user", "use the grid", null, true),
      said("agent", "On it"),
    ];
    expect(beforeLive(steered, run({ prompt: "bring leads" }))).toEqual(
      lines.slice(0, 2),
    );
  });
});

describe("a message Harbor sent after stopping the answer", () => {
  const sent = `${STEER_NOTE}\n\nuse the grid`;

  it("shows and edits as your words only, without Harbor's note to the agent", () => {
    expect(steeredWords(sent)).toBe("use the grid");
    expect(editableText(sent)).toBe("use the grid");
  });

  it("leaves any other message as it is", () => {
    expect(steeredWords("use the grid")).toBeNull();
    expect(editableText("use the grid")).toBe("use the grid");
  });
});
