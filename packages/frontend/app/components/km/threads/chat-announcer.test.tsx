import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { announcement, ChatAnnouncer } from "./chat-announcer";
import type { ChatLine } from "./model";
import type { LiveRun } from "./use-thread-run";

const QUIET = { running: false, learned: 0, sentBack: 0 };

function run(running: boolean, error: string | null = null): LiveRun {
  return {
    prompt: "hi",
    sentAt: "2026-12-12T10:00:00Z",
    parts: [],
    running,
    error,
  };
}

describe("what a screen reader hears from a chat", () => {
  it("says the agent finished, or why it stopped", () => {
    const busy = { ...QUIET, running: true };
    expect(announcement(busy, { ...QUIET, error: null }, "Claude Code")).toBe(
      "Claude Code finished answering.",
    );
    expect(
      announcement(busy, { ...QUIET, error: "The network dropped" }, "Codex"),
    ).toBe("Codex stopped: The network dropped");
  });

  it("says when Harbor learns or sends a command back, and nothing otherwise", () => {
    expect(
      announcement(QUIET, { ...QUIET, error: null, learned: 1 }, "Codex"),
    ).toBe("Harbor learned from this chat.");
    expect(
      announcement(QUIET, { ...QUIET, error: null, sentBack: 1 }, "Codex"),
    ).toBe("Harbor sent a command back to the agent.");
    expect(announcement(QUIET, { ...QUIET, error: null }, "Codex")).toBeNull();
  });

  it("announces a finished answer once, politely, and nothing on first look", () => {
    const lines: ChatLine[] = [];
    const { rerender } = render(
      <ChatAnnouncer lines={lines} live={run(true)} agent="Claude Code" />,
    );
    const region = screen.getByRole("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("");
    rerender(
      <ChatAnnouncer lines={lines} live={run(false)} agent="Claude Code" />,
    );
    expect(region.textContent).toBe("Claude Code finished answering.");
  });
});
