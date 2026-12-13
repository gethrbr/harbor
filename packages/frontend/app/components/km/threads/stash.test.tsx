import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import { ComposerHelpContext, resetComposerHelp } from "./composer-help";
import {
  MAX_STASHED,
  resetStashCache,
  restoredText,
  stashPreview,
  stashWords,
  takeStashed,
} from "./stash";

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

function setup(draftKey = "t1"): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <ComposerHelpContext.Provider
        value={{ draftKey, vendor: "claude", cwd: "/w" }}
      >
        <ReplyBox
          placeholder="Message Claude Code…"
          label="Send"
          hint={null}
          busy={false}
          onSubmit={vi.fn().mockResolvedValue(true)}
        />
      </ComposerHelpContext.Provider>
    </MemoryRouter>,
  );
}

const box = (): HTMLTextAreaElement =>
  screen.getByRole("combobox", { name: "Message Claude Code…" });

beforeEach(() => {
  window.localStorage.clear();
  resetStashCache();
  resetComposerHelp();
});

describe("stashing a draft", () => {
  it("Cmd+S puts the box's words aside and empties it; an empty box stashes nothing", () => {
    setup();
    fireEvent.keyDown(box(), { key: "s", metaKey: true });
    expect(screen.queryByRole("button", { name: /Stashed drafts/ })).toBeNull();

    fireEvent.change(box(), {
      target: { value: "Refactor the login form first" },
    });
    fireEvent.keyDown(box(), { key: "s", metaKey: true });
    expect(box().value).toBe("");
    expect(screen.getByRole("alert").textContent).toMatch(/^Stashed\./);
    expect(
      screen.getByRole("button", { name: "Stashed drafts, 1" }),
    ).toBeTruthy();
    // Kept on this computer.
    expect(window.localStorage.getItem("harbor.threads.stashed")).toContain(
      "Refactor the login form first",
    );
  });

  it("Ctrl+S works too, and Cmd+Shift+S is left alone", () => {
    setup();
    fireEvent.change(box(), { target: { value: "words" } });
    fireEvent.keyDown(box(), { key: "S", metaKey: true, shiftKey: true });
    expect(box().value).toBe("words");
    fireEvent.keyDown(box(), { key: "s", ctrlKey: true });
    expect(box().value).toBe("");
  });

  it("brings a stash back from the box's menu, in another chat too", async () => {
    stashWords("Write the migration", new Date("2026-12-11T10:00:00Z"));
    setup("another-chat");
    fireEvent.change(box(), { target: { value: "First this" } });
    const trigger = screen.getByRole("button", { name: "Stashed drafts, 1" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText("Write the migration"));
    await waitFor(() =>
      expect(box().value).toBe("First this\n\nWrite the migration"),
    );
    // Taken out of the stash.
    expect(screen.queryByRole("button", { name: /Stashed drafts/ })).toBeNull();
  });
});

describe("the stash list", () => {
  it("keeps the newest first, and the last twenty at most", () => {
    for (let index = 0; index < MAX_STASHED + 3; index += 1) {
      stashWords(`draft ${index}`);
    }
    resetStashCache();
    const kept = JSON.parse(
      window.localStorage.getItem("harbor.threads.stashed") ?? "[]",
    ) as { id: string; text: string }[];
    expect(kept).toHaveLength(MAX_STASHED);
    expect(kept[0]?.text).toBe(`draft ${MAX_STASHED + 2}`);
    expect(takeStashed(kept[0]!.id)).toBe(`draft ${MAX_STASHED + 2}`);
    expect(takeStashed(kept[0]!.id)).toBeNull();
  });

  it("restores into an empty box as is, else after what is there", () => {
    expect(restoredText("  ", "b")).toBe("b");
    expect(restoredText("a\n", "b")).toBe("a\n\nb");
  });

  it("previews the first line, cut short", () => {
    expect(stashPreview("  one\ntwo")).toBe("one");
    expect(stashPreview("x".repeat(80))).toBe(`${"x".repeat(60)}...`);
  });
});
