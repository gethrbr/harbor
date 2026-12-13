import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ChatAgentMessage, ChatToolLine, ChatTyping } from "./chat-parts";
import type { ChatLine } from "./model";
import { ReplyWithSteps } from "./reply-steps";
import { StreamingMarkdown, ToolGroup } from "./stream";
import {
  AGENT_REPLY,
  arrivedFrom,
  beforeLive,
  handedOver,
  LiveAnswer,
} from "./thread-view";
import type { LiveRun } from "./use-thread-run";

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
  const lines: ChatLine[] = [
    {
      kind: "message",
      message: { role: "user", text: "fix the list", at: null },
    } as ChatLine,
  ];

  it("steps aside once the chat as read ends with the words sent", () => {
    expect(handedOver(run({ running: false }), lines)).toBe(true);
  });

  it("stays while it runs or when it failed", () => {
    expect(handedOver(run({}), lines)).toBe(false);
    expect(handedOver(run({ running: false, error: "no" }), lines)).toBe(false);
  });
});

describe("the chat read again while an answer runs", () => {
  const said = (role: "user" | "agent", text: string): ChatLine =>
    ({ kind: "message", message: { role, text, at: null } }) as ChatLine;
  const lines = [
    said("user", "first"),
    said("agent", "done"),
    said("user", "bring leads"),
    said("agent", "Thinking about it"),
  ];

  it("leaves out the running turn, which the live answer shows", () => {
    expect(beforeLive(lines, "bring leads ")).toEqual(lines.slice(0, 2));
  });

  it("keeps the whole chat when nothing runs or the turn is not in it yet", () => {
    expect(beforeLive(lines, null)).toBe(lines);
    expect(beforeLive(lines, "something else")).toBe(lines);
  });
});
