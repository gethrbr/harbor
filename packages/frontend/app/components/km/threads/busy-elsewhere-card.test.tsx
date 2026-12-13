import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BUSY_ELSEWHERE } from "./busy-elsewhere";
import { BusyElsewhereCard } from "./busy-elsewhere-card";
import { LiveAnswer } from "./thread-view";

describe("BusyElsewhereCard", () => {
  it("says why in plain words and keeps the message on the card", () => {
    render(
      <BusyElsewhereCard
        text={"ship the fix\nand the tests"}
        onCopy={() => undefined}
        onRetry={() => undefined}
      />,
    );
    const card = screen.getByRole("alert", { name: "Message not sent" });
    expect(card).toHaveTextContent(BUSY_ELSEWHERE);
    expect(card).toHaveTextContent("Your message was not sent.");
    expect(card).toHaveTextContent("ship the fix");
    expect(card.textContent).not.toMatch(/claude attach|claude stop|--fork/);
  });

  it("Continue in a copy and Try again call their actions", () => {
    const onCopy = vi.fn();
    const onRetry = vi.fn();
    render(<BusyElsewhereCard text="go" onCopy={onCopy} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue in a copy" }));
    expect(onCopy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("offers no copy where one cannot be made", () => {
    render(<BusyElsewhereCard text="go" onRetry={() => undefined} />);
    expect(
      screen.queryByRole("button", { name: "Continue in a copy" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says how many images went with it", () => {
    render(
      <BusyElsewhereCard
        text="look"
        images={["blob:1", "blob:2"]}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByText("With 2 images")).toBeTruthy();
  });
});

describe("LiveAnswer for a message the chat never got", () => {
  const unsent = {
    prompt: "ship the fix",
    sentAt: "2026-12-12T11:00:00.000Z",
    parts: [],
    running: false,
    error: BUSY_ELSEWHERE,
    unsent: true,
  };

  it("shows the card with the words, not a sent bubble or a red error", () => {
    const onCopy = vi.fn();
    render(
      <LiveAnswer
        run={unsent}
        agent="Claude Code"
        threadId="a"
        onCopyUnsent={onCopy}
      />,
    );
    const card = screen.getByRole("alert", { name: "Message not sent" });
    expect(card).toHaveTextContent("ship the fix");
    // The words show once, on the card: no bubble says they went.
    expect(screen.getAllByText("ship the fix")).toHaveLength(1);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Continue in a copy" }));
    expect(onCopy).toHaveBeenCalledTimes(1);
  });
});
