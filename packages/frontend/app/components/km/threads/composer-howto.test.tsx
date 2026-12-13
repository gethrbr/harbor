import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import {
  type ComposerHelp,
  ComposerHelpContext,
  harborCommand,
  harborCommands,
  howToItems,
  menuQuery,
  resetComposerHelp,
} from "./composer-help";
import type { HowToHere } from "./work-here";

// What Harbor will give the agent is another test's: it reads Harbor's lists.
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

const HOW_TOS: HowToHere[] = [
  {
    id: "h1",
    title: "Release the CLI",
    whenToUse: "When a new version goes to npm",
  },
  { id: "h2", title: "Rotate the keys", whenToUse: "Every quarter" },
  { id: "h3", title: "Deploy the site", whenToUse: "After a release" },
];

const ASK = (title: string): string =>
  `Follow Harbor's how-to "${title}": open it first, then do its steps.`;

beforeEach(() => {
  resetComposerHelp();
  window.localStorage.clear();
});

describe("/howto, in the words", () => {
  it("opens the how-to menu after /howto and a space, with the words after it", () => {
    expect(menuQuery("/howto ", 7)).toEqual({ kind: "howto", query: "" });
    expect(menuQuery("/howto rel", 10)).toEqual({
      kind: "howto",
      query: "rel",
    });
    expect(menuQuery("/howto", 6)).toEqual({ kind: "slash", query: "howto" });
    expect(menuQuery("/howto a\nb", 10)).toBeNull();
  });

  it("finds a how-to by its title first, then by when it applies", () => {
    expect(howToItems(HOW_TOS, "").map((item) => item.label)).toEqual([
      "Release the CLI",
      "Rotate the keys",
      "Deploy the site",
    ]);
    expect(howToItems(HOW_TOS, "release").map((item) => item.label)).toEqual([
      "Release the CLI",
      "Deploy the site",
    ]);
    expect(howToItems(HOW_TOS, "quarter")[0]?.insert).toBe(
      ASK("Rotate the keys"),
    );
    expect(howToItems(HOW_TOS, "nothing like it")).toEqual([]);
  });

  it("offers /howto only where the how-tos are known", () => {
    const base: ComposerHelp = { draftKey: null, vendor: "claude", cwd: "/w" };
    expect(harborCommands(base).map((item) => item.label)).not.toContain(
      "/howto",
    );
    expect(
      harborCommands({ ...base, howTos: [] }).map((item) => item.label),
    ).toContain("/howto");
  });

  it("reads /howto sent as it is", () => {
    expect(harborCommand("/howto")).toEqual({ kind: "howto", text: "" });
    expect(harborCommand("/howto  rotate ")).toEqual({
      kind: "howto",
      text: "rotate",
    });
  });
});

function setup(help: Partial<ComposerHelp> = {}): {
  onSubmit: ReturnType<typeof vi.fn>;
} {
  const onSubmit = vi.fn().mockResolvedValue(true);
  render(
    <ComposerHelpContext.Provider
      value={{
        draftKey: "t1",
        vendor: "claude",
        cwd: "/w",
        howTos: HOW_TOS,
        ...help,
      }}
    >
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send"
        hint={null}
        busy={false}
        onSubmit={onSubmit}
      />
    </ComposerHelpContext.Provider>,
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

describe("the box's /howto", () => {
  it("picks /howto, then a how-to, and puts the ask in the box to send", async () => {
    const { onSubmit } = setup();
    type("/how");
    await screen.findByRole("option", { name: /\/howto/ });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(box()).toHaveValue("/howto ");
    type("/howto rot");
    fireEvent.click(
      await screen.findByRole("option", { name: /Rotate the keys/ }),
    );
    expect(box()).toHaveValue(ASK("Rotate the keys"));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(ASK("Rotate the keys")),
    );
  });

  it("says when no how-to reaches the folder", async () => {
    setup({ howTos: [] });
    type("/howto ");
    expect(
      await screen.findByText("No how-tos reach this folder yet."),
    ).toBeVisible();
  });

  it("asks for a pick when /howto is sent bare, and sends nothing", async () => {
    const { onSubmit } = setup();
    type("/howto");
    await screen.findByRole("option", { name: /\/howto/ });
    // Typed out in full, Enter sends it: Harbor answers it instead.
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Pick a how-to after /howto, then send.",
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
