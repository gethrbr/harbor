import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ChatBubble, ChatEvent } from "./chat-parts";
import { ReplyBox } from "./composer";

describe("ReplyBox", () => {
  const setup = (onSubmit: (text: string) => Promise<boolean>, busy = false) =>
    render(
      <ReplyBox
        placeholder="Add a rule for harbor…"
        label="Save the rule"
        hint="Every agent in harbor gets it on its next prompt."
        busy={busy}
        onSubmit={onSubmit}
      />,
    );

  it("saves on Enter and empties once the words were taken", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    setup(onSubmit);
    const box = screen.getByRole("textbox", { name: "Add a rule for harbor…" });
    fireEvent.change(box, { target: { value: "  never push to master  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("never push to master");
    await waitFor(() => expect(box).toHaveValue(""));
  });

  it("keeps the words when the save failed", async () => {
    const onSubmit = vi.fn().mockResolvedValue(false);
    setup(onSubmit);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "use pnpm" } });
    fireEvent.click(screen.getByRole("button", { name: "Save the rule" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(box).toHaveValue("use pnpm");
  });

  it("Shift+Enter is a new line, not a save", () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    setup(onSubmit);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "one" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("cannot save nothing, or save twice while saving", () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const { rerender } = setup(onSubmit);
    expect(
      screen.getByRole("button", { name: "Save the rule" }),
    ).toBeDisabled();
    rerender(
      <ReplyBox
        placeholder="Add a rule for harbor…"
        label="Save the rule"
        hint="hint"
        busy
        onSubmit={onSubmit}
      />,
    );
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "words" },
    });
    expect(
      screen.getByRole("button", { name: "Save the rule" }),
    ).toBeDisabled();
  });
});

describe("ChatBubble", () => {
  it("shows an agent's image marker as a chip, not as raw text", () => {
    render(<ChatBubble text="[Image #2] why is this red" at={null} />);
    expect(screen.queryByText(/\[Image #2\]/)).toBeNull();
    expect(screen.getByText("Image")).toBeInTheDocument();
    expect(screen.getByText("why is this red")).toBeInTheDocument();
  });

  it("offers Copy for its words", () => {
    render(<ChatBubble text="hello" at="2026-12-10T10:00:00.000Z" />);
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });
});

describe("ChatEvent", () => {
  it("names Harbor as the one who did it", () => {
    render(<ChatEvent>sent your rules with the first prompt</ChatEvent>);
    expect(screen.getByText("Harbor")).toBeInTheDocument();
    expect(
      screen.getByText("sent your rules with the first prompt"),
    ).toBeInTheDocument();
  });
});

describe("ReplyBox while the agent answers", () => {
  it("turns send into Stop", () => {
    const onStop = vi.fn();
    render(
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send to Claude Code"
        hint={null}
        busy
        onSubmit={() => Promise.resolve(true)}
        onStop={onStop}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Send to Claude Code" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledOnce();
  });
});
