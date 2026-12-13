import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ChatLearned, ChatStopped } from "./memory-lines";
import type { ThreadBlock, ThreadLearning } from "./model";

const learning: ThreadLearning = {
  id: "c1",
  shortId: "lrn_0001",
  text: "Use pnpm, never npm.",
  kind: "CONVENTION",
  status: "staged",
  createdAt: "2026-12-10T10:00:30.000Z",
  sessionId: "s1",
  said: null,
  recommendationId: null,
  rule: null,
  messageIndex: 0,
};

describe("ChatLearned", () => {
  it("shows the rule, where it stands, and undoes it", async () => {
    const onUndo = vi.fn().mockResolvedValue(true);
    render(<ChatLearned learning={learning} onUndo={onUndo} />);
    expect(screen.getByText("Use pnpm, never npm.")).toBeTruthy();
    expect(screen.getByText(/Waiting for your review/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText(/Undone/)).toBeTruthy());
    expect(onUndo).toHaveBeenCalledWith(learning);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("keeps the line as it was when Undo was refused", async () => {
    const onUndo = vi.fn().mockResolvedValue(false);
    render(
      <ChatLearned
        learning={{ ...learning, status: "live" }}
        onUndo={onUndo}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy(),
    );
    expect(screen.getByText(/Every agent gets it now/)).toBeTruthy();
  });

  it("says a saved preference is theirs and live, and undoes it", async () => {
    const preference: ThreadLearning = {
      ...learning,
      id: "pp_1",
      shortId: null,
      text: "When listing several items, put each on its own bullet.",
      kind: "PREFERENCE",
      status: "live",
    };
    const onUndo = vi.fn().mockResolvedValue(true);
    render(<ChatLearned learning={preference} onUndo={onUndo} />);
    expect(
      screen.getByText(/Your preference, every agent gets it now/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText(/Undone/)).toBeTruthy());
    expect(onUndo).toHaveBeenCalledWith(preference);
    expect(screen.queryByText(/Your preference/)).toBeNull();
  });

  it("offers no Undo when Harbor cannot be asked, or when it is already gone", () => {
    const { rerender } = render(<ChatLearned learning={learning} />);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    rerender(
      <ChatLearned
        learning={{ ...learning, status: "dismissed" }}
        onUndo={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByText(/Not kept/)).toBeTruthy();
  });
});

describe("ChatStopped", () => {
  const block: ThreadBlock = {
    at: "2026-12-10T10:06:00.000Z",
    outcome: "denied",
    mode: "block",
    via: "command",
    subject: "npm publish",
    ruleId: "g1",
    rule: "Never publish from a laptop.",
    code: null,
    messageIndex: 0,
  };

  it("names what was stopped and the rule that did it", () => {
    render(<ChatStopped block={block} />);
    expect(screen.getByText(/Harbor stopped/)).toBeTruthy();
    expect(screen.getByText("npm publish")).toBeTruthy();
    expect(screen.getByText(/Never publish from a laptop/)).toBeTruthy();
  });

  it("says held for your OK when the guard asked instead", () => {
    render(<ChatStopped block={{ ...block, outcome: "asked" }} />);
    expect(screen.getByText(/Harbor held/)).toBeTruthy();
    expect(screen.getByText(/for your OK/)).toBeTruthy();
  });
});
