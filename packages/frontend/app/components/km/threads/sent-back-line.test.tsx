import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { chatLines, type ThreadMessage, type ThreadSentBack } from "./model";
import { ChatSentBack, sentBackSubject } from "./sent-back-line";
import { sendsBackFromPage } from "./use-thread-run";

const sentBack: ThreadSentBack = {
  at: "2026-12-11T10:06:00.000Z",
  mode: "block",
  via: "file",
  subject: "Edit /repo/src/generated/api.ts",
  ruleId: "g1",
  rule: "Never hand-edit files under src/generated.",
  messageIndex: 0,
};

describe("ChatSentBack", () => {
  it("says Harbor sent it back, with the rule in its own words and the file that broke it", () => {
    render(<ChatSentBack sentBack={sentBack} />);
    expect(screen.getByText(/Harbor sent it back:/)).toBeTruthy();
    expect(
      screen.getByText(/Never hand-edit files under src\/generated\./),
    ).toBeTruthy();
    expect(screen.getByText("/repo/src/generated/api.ts")).toBeTruthy();
    expect(screen.getByText(/The change to/)).toBeTruthy();
    expect(screen.getByText(/in Block\./)).toBeTruthy();
  });

  it("names a command as it ran, and a Hold rule as Hold", () => {
    render(
      <ChatSentBack
        sentBack={{
          ...sentBack,
          via: "command",
          subject: "npm publish",
          mode: "hold",
        }}
      />,
    );
    expect(screen.getByText("npm publish")).toBeTruthy();
    expect(screen.getByText(/Running/)).toBeTruthy();
    expect(screen.getByText(/in Hold\./)).toBeTruthy();
  });

  it("drops the tool word from a file subject only", () => {
    expect(sentBackSubject(sentBack)).toBe("/repo/src/generated/api.ts");
    expect(
      sentBackSubject({ ...sentBack, via: "command", subject: "Edit thing" }),
    ).toBe("Edit thing");
  });
});

describe("chatLines with sent-back turns", () => {
  const messages: ThreadMessage[] = [
    {
      role: "user",
      text: "Regenerate the client",
      at: "2026-12-11T10:00:00.000Z",
    },
    { role: "agent", text: "Done.", at: "2026-12-11T10:05:00.000Z" },
  ];

  it("puts the line under the person's message whose turn broke the rule", () => {
    const lines = chatLines(messages, [], { sentBack: [sentBack] });
    expect(lines.map((line) => line.kind)).toEqual([
      "message",
      "sent-back",
      "message",
    ]);
  });

  it("puts one with no message at the foot", () => {
    const lines = chatLines(messages, [], {
      sentBack: [{ ...sentBack, messageIndex: null }],
    });
    expect(lines[lines.length - 1]?.kind).toBe("sent-back");
  });
});

describe("sendsBackFromPage", () => {
  it("is Codex only, and never in plan mode", () => {
    expect(sendsBackFromPage("codex", "edits")).toBe(true);
    expect(sendsBackFromPage("codex", "plan")).toBe(false);
    expect(sendsBackFromPage("claude-code", "edits")).toBe(false);
  });
});
