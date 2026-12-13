import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { hasSteps, type OpinionAction, ReplyActions } from "./reply-actions";

const STEPS = "Do this:\n\n1. Open the folder\n2. Run the tests\n3. Push";
const FINDINGS = "What I found:\n\n- the cache is cold\n- the key is wrong";

function show(
  props: Partial<React.ComponentProps<typeof ReplyActions>> = {},
): HTMLElement {
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ReplyActions
        text={STEPS}
        at="2026-12-12T10:23:00.000Z"
        latest={false}
        {...props}
      />
    </QueryClientProvider>,
  );
  return container.querySelector("[data-reply-actions]") as HTMLElement;
}

const OPINION: OpinionAction = {
  choice: { vendor: "codex", model: null },
  onPick: vi.fn(),
  onAsk: vi.fn(),
  agent: "Codex",
};

describe("hasSteps", () => {
  it("is two or more numbered items", () => {
    expect(hasSteps(STEPS)).toBe(true);
    expect(hasSteps("1) one\n2) two")).toBe(true);
    expect(hasSteps("1. only one")).toBe(false);
  });

  it("is not a bulleted list, or numbers inside a code block", () => {
    expect(hasSteps(FINDINGS)).toBe(false);
    expect(hasSteps("```\n1. a\n2. b\n```")).toBe(false);
  });
});

describe("the reply's action row", () => {
  it("runs Copy, Save as how-to, Second opinion, then the time, in one row", () => {
    const row = show({ onSaveHowTo: vi.fn(), opinion: OPINION });
    const labels = Array.from(row.querySelectorAll("button, time")).map(
      (element) =>
        element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
    );
    expect(labels[0]).toBe("Copy");
    expect(labels[1]).toBe("Save as how-to");
    expect(labels[2]).toBe("Second opinion from Codex");
    // The model picker is the chevron half of the same button.
    expect(labels[3]).toMatch(/^Codex,/);
    expect(row.lastElementChild?.tagName).toBe("TIME");
  });

  it("leaves out what does not apply, never greys it", () => {
    show({ text: FINDINGS, onSaveHowTo: vi.fn(), opinion: null });
    expect(screen.queryByRole("button", { name: /Save as how-to/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Second opinion/ })).toBeNull();
    for (const button of screen.getAllByRole("button")) {
      expect(button).not.toBeDisabled();
    }
  });

  it("always shows under the newest reply, else on hover or focus", () => {
    expect(show({ latest: true }).className).not.toContain("opacity-0");
    cleanup();
    const older = show({ latest: false });
    expect(older.className).toContain("opacity-0");
    expect(older.className).toContain("group-hover/message:opacity-100");
    expect(older.className).toContain("focus-within:opacity-100");
  });

  it("gives every action the same 28px height", () => {
    const row = show({ onSaveHowTo: vi.fn(), opinion: OPINION });
    for (const button of row.querySelectorAll("button")) {
      expect(button.className).toContain("h-7");
    }
  });
});
