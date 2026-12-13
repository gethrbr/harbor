import { useEffect } from "react";

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import { ComposerHelpContext, resetComposerHelp } from "./composer-help";
import type { MemorySearch } from "./memory-search";

vi.mock("@/components/km/threads/memory-preview", () => ({
  MemoryPreview: () => null,
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    threadFiles: () =>
      Promise.resolve({ ok: true, state: "repo", files: [], capped: false }),
    agentCommands: () => Promise.resolve({ ok: true, commands: [] }),
  }),
}));

/** What Harbor's memory answers, and every search the box asked for. */
const answers: { next: MemorySearch } = { next: { state: "idle" } };
const asked: string[] = [];

vi.mock("@/components/km/threads/memory-search", () => ({
  MemorySearchProbe: ({
    words,
    onChange,
  }: {
    words: string;
    onChange: (search: MemorySearch) => void;
  }) => {
    useEffect(() => {
      asked.push(words);
      onChange(words.trim() === "" ? { state: "idle" } : answers.next);
    }, [words, onChange]);
    return null;
  },
}));

const HIT = {
  key: "rule:c1",
  kind: "rule" as const,
  conventionId: "c1",
  text: "Use pnpm, never npm",
  where: "Rule for harbor",
  href: "/library?edit=c1",
  reference: 'Harbor rule: "Use pnpm, never npm"',
};

function setup(): { onSubmit: ReturnType<typeof vi.fn> } {
  const onSubmit = vi.fn().mockResolvedValue(true);
  render(
    <MemoryRouter>
      <ComposerHelpContext.Provider
        value={{ draftKey: "t1", vendor: "claude", cwd: "/w" }}
      >
        <ReplyBox
          placeholder="Message Claude Code…"
          label="Send"
          hint={null}
          busy={false}
          onSubmit={onSubmit}
        />
      </ComposerHelpContext.Provider>
    </MemoryRouter>,
  );
  return { onSubmit };
}

const box = (): HTMLTextAreaElement =>
  screen.getByRole("combobox", { name: "Message Claude Code…" });

function type(value: string): void {
  // A person types with the cursor in the box; the menu shows only then.
  box().focus();
  fireEvent.change(box(), {
    target: { value, selectionStart: value.length },
  });
}

beforeEach(() => {
  resetComposerHelp();
  window.localStorage.clear();
  asked.length = 0;
  answers.next = { state: "ready", hits: [HIT] };
});

describe("the box's /recall", () => {
  it("searches Harbor's memory and adds the pick as a short line, sending nothing", async () => {
    const { onSubmit } = setup();
    type("/recall npm");
    const option = await screen.findByRole("option", {
      name: /Use pnpm, never npm/,
    });
    expect(asked).toContain("npm");
    expect(
      screen.getByRole("link", { name: "Open Use pnpm, never npm" }),
    ).toHaveAttribute("href", "/library?edit=c1");
    fireEvent.click(option);
    expect(box()).toHaveValue('Harbor rule: "Use pnpm, never npm" ');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("finds /memory too", async () => {
    setup();
    type("/memory npm");
    expect(
      await screen.findByRole("option", { name: /Use pnpm, never npm/ }),
    ).toBeVisible();
  });

  it("says when nothing matches, and never sends the search to the agent", async () => {
    answers.next = { state: "ready", hits: [] };
    const { onSubmit } = setup();
    type("/recall zebra");
    expect(
      await screen.findByText(
        "Nothing in Harbor's memory matches those words.",
      ),
    ).toBeVisible();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Nothing in Harbor's memory matches those words.",
    );
    await waitFor(() => expect(onSubmit).not.toHaveBeenCalled());
  });
});
