import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadingStep } from "./reading-step";

const READING = { seq: 1, state: "reading" } as const;

describe("First look, reading this computer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never shows a frozen 0 while it reads: each row says Reading, with a wait line and a clock", () => {
    render(
      <ReadingStep scan={READING} result={null} found={[]} onNext={vi.fn()} />,
    );
    // Seven agents (Antigravity among them) and past chats, each still reading.
    expect(screen.getAllByText("Reading…")).toHaveLength(8);
    expect(screen.getByText("Antigravity")).toBeInTheDocument();
    expect(screen.queryByText("0")).toBeNull();
    expect(
      screen.getByText(
        "This can take a minute or two when you have many projects.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("0:00")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(screen.getByText("1:05")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/—/);
  });

  it("drops the wait line once the numbers are in", () => {
    render(
      <ReadingStep
        scan={{ seq: 2, state: "done", agents: { claude: 3 } }}
        result={{ agents: { claude: 3 }, chats: null, total: 3 }}
        found={["claude"]}
        onNext={vi.fn()}
      />,
    );
    expect(screen.queryByText("Reading…")).toBeNull();
    expect(document.querySelector("[data-reading-wait]")).toBeNull();
  });

  it("says Not read, not Reading, when the scan failed", () => {
    render(
      <ReadingStep
        scan={{ seq: 3, state: "failed", error: "No access to the folder." }}
        result={null}
        found={["claude"]}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.queryByText("Reading…")).toBeNull();
    expect(screen.getAllByText("Not read").length).toBeGreaterThan(0);
    expect(document.querySelector("[data-reading-wait]")).toBeNull();
  });
});
