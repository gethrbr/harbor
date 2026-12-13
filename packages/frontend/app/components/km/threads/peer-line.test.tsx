import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { chatLines, type ThreadMessage, type ThreadPeerMessage } from "./model";
import { ChatPeerMessage } from "./peer-line";

// As `harbor thread --json` gives it, read off a real teammate notice.
const PEER: ThreadPeerMessage = {
  from: "pr-tab",
  summary: "[to panel-design] Tell panel-design about PR tab edits",
  text: "The PR tab is built.\n\n**Files**\n- `thread-prs.ts` (new)",
  at: "2026-12-11T20:52:22.000Z",
  messageIndex: 0,
};

const MESSAGES: ThreadMessage[] = [
  { role: "user", text: "Build the PR tab", at: "2026-12-11T20:00:00.000Z" },
  { role: "agent", text: "On it.", at: "2026-12-11T20:00:05.000Z" },
];

describe("a message from another agent session", () => {
  it("is one quiet line with who sent it and the summary, not the person's bubble", () => {
    render(<ChatPeerMessage peer={PEER} />);
    const line = screen.getByRole("button", { expanded: false });
    expect(line.textContent).toBe(
      "Message from pr-tab · Tell panel-design about PR tab edits",
    );
    // The words are folded away until asked for, then read as Markdown, unescaped.
    expect(screen.queryByText("Files")).toBeNull();
    fireEvent.click(line);
    expect(screen.getByText("Files").tagName).toBe("STRONG");
    expect(screen.getByText("thread-prs.ts").tagName).toBe("CODE");
    expect(document.body.textContent).not.toContain("\\n");
  });

  it("sits under the turn it arrived in, between the person's words and the reply", () => {
    const lines = chatLines(MESSAGES, [], { peers: [PEER] });
    expect(lines.map((line) => line.kind)).toEqual([
      "message",
      "peer",
      "message",
    ]);
  });
});
