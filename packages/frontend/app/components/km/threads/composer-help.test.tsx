import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import {
  type ComposerHelp,
  ComposerHelpContext,
  filterFiles,
  fuzzyScore,
  harborCommand,
  menuQuery,
  resetComposerHelp,
  slashItems,
} from "./composer-help";
import { readDraft, writeDraft } from "./drafts";
import type { ThreadUsage } from "./model";

const bridge = vi.hoisted(() => ({
  files: [] as string[],
  fileCalls: [] as unknown[],
  commandCalls: [] as unknown[],
  moreCommands: [] as { name: string; scope: string; description: string }[],
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    threadFiles: (request: unknown) => {
      bridge.fileCalls.push(request);
      return Promise.resolve({
        ok: true,
        state: "repo",
        files: bridge.files,
        capped: false,
      });
    },
    agentCommands: (request: unknown) => {
      bridge.commandCalls.push(request);
      return Promise.resolve({
        ok: true,
        commands: [
          { name: "review", scope: "project", description: "Review the diff" },
          { name: "ship", scope: "user", description: "" },
          ...bridge.moreCommands,
        ],
      });
    },
  }),
}));

beforeEach(() => {
  resetComposerHelp();
  window.localStorage.clear();
  bridge.files = ["src/cart.ts", "src/checkout/total.ts", "README.md"];
  bridge.fileCalls.length = 0;
  bridge.commandCalls.length = 0;
  bridge.moreCommands = [];
});

describe("what the words at the cursor open", () => {
  it("opens commands for a / at the very start, until a space", () => {
    expect(menuQuery("/ru", 3)).toEqual({ kind: "slash", query: "ru" });
    expect(menuQuery("/", 1)).toEqual({ kind: "slash", query: "" });
    expect(menuQuery("/rule keep it", 13)).toBeNull();
    expect(menuQuery("see /rule", 9)).toBeNull();
  });

  it("opens files for an @ word at the cursor", () => {
    expect(menuQuery("look at @src/ca", 15)).toEqual({
      kind: "mention",
      query: "src/ca",
      start: 8,
    });
    expect(menuQuery("@", 1)).toEqual({ kind: "mention", query: "", start: 0 });
    expect(menuQuery("mail me@home", 12)).toBeNull();
    expect(menuQuery("@cart and more", 14)).toBeNull();
  });

  it("matches files fuzzily, the file's own name first", () => {
    expect(fuzzyScore("src/cart.ts", "xyz")).toBeNull();
    expect(filterFiles(bridge.files, "cart")[0]).toBe("src/cart.ts");
    expect(filterFiles(bridge.files, "sct")).toContain("src/checkout/total.ts");
    expect(filterFiles(["a", "b", "c"], "", 2)).toHaveLength(2);
  });

  it("reads Harbor's own commands, and leaves the rest for the agent", () => {
    expect(harborCommand("/rule  Use pnpm ")).toEqual({
      kind: "rule",
      text: "Use pnpm",
    });
    expect(harborCommand("/rule")).toEqual({ kind: "rule", text: "" });
    expect(harborCommand("/handoff")).toEqual({
      kind: "handoff",
      text: "handoff",
    });
    expect(harborCommand("/handoff pick")).toEqual({
      kind: "handoff",
      text: "handoff pick",
    });
    expect(harborCommand("/clear")).toEqual({ kind: "clear" });
    // Words on more than one line are still the command's.
    expect(harborCommand("/second is this safe?\nsee the diff")).toEqual({
      kind: "second",
      text: "is this safe?\nsee the diff",
    });
    expect(harborCommand("/handoff to codex\nkeep the tests")).toEqual({
      kind: "handoff",
      text: "handoff to codex\nkeep the tests",
    });
    expect(harborCommand("/review this")).toBeNull();
    expect(harborCommand("/rules")).toBeNull();
  });

  it("lists Harbor's commands first, then the agent's built-ins, then the person's own, filtered", () => {
    const help: ComposerHelp = {
      draftKey: null,
      vendor: "claude",
      cwd: "/w",
      onRule: () => Promise.resolve(true),
      onClear: () => undefined,
    };
    const commands = [
      { name: "deploy", scope: "project" as const, description: "" },
    ];
    const all = slashItems(help, commands, "");
    expect(all.map((item) => item.label)).toEqual([
      "/rule",
      "/recall",
      "/handoff",
      "/clear",
      "/compact",
      "/init",
      "/code-review",
      "/context",
      "/usage",
      "/model",
      "/effort",
      "/deploy",
    ]);
    expect([...new Set(all.map((item) => item.group))]).toEqual([
      "Harbor",
      "Claude Code",
      "Your commands",
    ]);
    expect(slashItems(help, commands, "dep").map((item) => item.label)).toEqual(
      ["/deploy"],
    );
    expect(
      slashItems({ draftKey: null, vendor: null, cwd: null }, [], "").map(
        (item) => item.label,
      ),
    ).toEqual(["/handoff"]);
  });
});

function setup(help: Partial<ComposerHelp> = {}): {
  onSubmit: ReturnType<typeof vi.fn>;
  onRule: ReturnType<typeof vi.fn>;
  onClear: ReturnType<typeof vi.fn>;
  unmount: () => void;
} {
  const onSubmit = vi.fn().mockResolvedValue(true);
  const onRule = vi.fn().mockResolvedValue(true);
  const onClear = vi.fn();
  const value: ComposerHelp = {
    draftKey: "t1",
    vendor: "claude",
    cwd: "/w",
    onRule,
    onClear,
    ...help,
  };
  const { unmount } = render(
    <ComposerHelpContext.Provider value={value}>
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send"
        hint={null}
        busy={false}
        onSubmit={onSubmit}
      />
    </ComposerHelpContext.Provider>,
  );
  return { onSubmit, onRule, onClear, unmount };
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

describe("the box's / menu", () => {
  it("lists Harbor's commands and the agent's own, read for this folder", async () => {
    setup();
    type("/");
    expect(
      await screen.findByRole("option", { name: /\/review/ }),
    ).toBeVisible();
    const names = screen
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(names[0]).toContain("/rule");
    expect(bridge.commandCalls).toEqual([{ cwd: "/w", vendor: "claude" }]);
  });

  it("puts a picked agent command in the box, to send as typed", async () => {
    const { onSubmit } = setup();
    type("/sh");
    await screen.findByRole("option", { name: /\/ship/ });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(box()).toHaveValue("/ship ");
    expect(onSubmit).not.toHaveBeenCalled();
    type("/ship the cart");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith("/ship the cart"),
    );
  });

  it("saves /rule as a rule, not a message", async () => {
    const { onSubmit, onRule } = setup();
    type("/rule Use pnpm, never npm");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() =>
      expect(onRule).toHaveBeenCalledWith("Use pnpm, never npm"),
    );
    expect(onSubmit).not.toHaveBeenCalled();
    await waitFor(() => expect(box()).toHaveValue(""));
  });

  it("asks for the words of an empty /rule", async () => {
    const { onRule } = setup();
    type("/rule ");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Write the rule after /rule",
    );
    expect(onRule).not.toHaveBeenCalled();
  });

  it("sends /handoff as the words Harbor's hooks read", async () => {
    const { onSubmit } = setup();
    type("/handoff");
    // Typed out in full, Enter sends it rather than picking it again.
    await screen.findByRole("option", { name: /\/handoff/ });
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("handoff"));
  });

  it("starts a new chat on /clear", async () => {
    const { onClear, onSubmit } = setup();
    type("/cl");
    fireEvent.click(await screen.findByRole("option", { name: /\/clear/ }));
    expect(onClear).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(box()).toHaveValue("");
  });

  it("forgets the chat's draft when /clear leaves the chat", async () => {
    // The page closes the chat at once, as /clear opens New chat.
    const leave = { now: (): void => undefined };
    const { unmount } = setup({ onClear: () => leave.now() });
    leave.now = unmount;
    type("/cl");
    fireEvent.click(await screen.findByRole("option", { name: /\/clear/ }));
    expect(readDraft("t1")).toBe("");
  });

  it("sends with Cmd+Enter while the menu is open, as it says", async () => {
    const { onClear, onSubmit } = setup();
    type("/cl");
    await screen.findByRole("option", { name: /\/clear/ });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/cl"));
    expect(onClear).not.toHaveBeenCalled();
  });

  it("closes on Escape and moves with the arrows", async () => {
    setup();
    type("/");
    await screen.findByRole("option", { name: /\/review/ });
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("goes a page with PageDown and PageUp, and Home stays the box's", async () => {
    setup();
    type("/");
    await screen.findByRole("option", { name: /\/review/ });
    const lit = (): number =>
      screen
        .getAllByRole("option")
        .findIndex((option) => option.getAttribute("aria-selected") === "true");
    const count = screen.getAllByRole("option").length;
    fireEvent.keyDown(box(), { key: "PageDown" });
    expect(lit()).toBe(Math.min(8, count - 1));
    fireEvent.keyDown(box(), { key: "PageUp" });
    expect(lit()).toBe(0);
    const home = new KeyboardEvent("keydown", {
      key: "Home",
      bubbles: true,
      cancelable: true,
    });
    box().dispatchEvent(home);
    expect(home.defaultPrevented).toBe(false);
  });

  it("closes when the cursor leaves the box, and opens again when it comes back", async () => {
    setup();
    type("/");
    await screen.findByRole("option", { name: /\/review/ });
    box().blur();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    box().focus();
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
  });
});

const USAGE: ThreadUsage = {
  input: 2_000,
  output: 40_000,
  cacheRead: 1_200_000,
  cacheWrite: 0,
  models: ["claude-opus-4-1"],
  estimatedCostUsd: 3.1,
  pricesAsOf: "2026-12-01",
  turns: [],
  context: { used: 84_000, window: 200_000, model: "claude-opus-4-1" },
  billing: "api",
  limits: null,
};

const optionNames = (): string[] =>
  screen.getAllByRole("option").map((option) => option.textContent ?? "");

describe("the agent's built-in commands", () => {
  it("lists Claude Code's under its name, after Harbor's", async () => {
    setup();
    type("/");
    await screen.findByRole("option", { name: /\/compact/ });
    expect(screen.getByText("Claude Code")).toBeVisible();
    expect(screen.getByText("Harbor")).toBeVisible();
    expect(screen.getByText("Your commands")).toBeVisible();
    const names = optionNames();
    // After Harbor's /rule, /recall, /handoff and /clear.
    expect(names.findIndex((name) => name.startsWith("/compact"))).toBe(4);
    expect(screen.getByRole("option", { name: /\/compact/ })).toHaveTextContent(
      "Compact: shrink the chat so far to free context",
    );
  });

  it("offers Codex only what Harbor does itself, since codex exec sends a /command as plain words", async () => {
    setup({ vendor: "codex" });
    type("/");
    await screen.findByRole("option", { name: /\/usage/ });
    expect(screen.getByText("Codex")).toBeVisible();
    const names = optionNames();
    expect(names.some((name) => name.startsWith("/compact"))).toBe(false);
    expect(names.some((name) => name.startsWith("/init"))).toBe(false);
    expect(names.some((name) => name.startsWith("/context"))).toBe(true);
  });

  it("offers none for an agent Harbor has not checked", async () => {
    setup({ vendor: "cursor" });
    type("/");
    await screen.findByRole("option", { name: /\/handoff/ });
    expect(optionNames().some((name) => name.startsWith("/usage"))).toBe(false);
  });

  it("sends /compact to the agent as typed, words and all", async () => {
    const { onSubmit } = setup();
    type("/compact keep the API notes");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith("/compact keep the API notes"),
    );
  });

  it("answers /usage and /cost from the chat's own usage, without sending", async () => {
    const { onSubmit } = setup({ usage: USAGE });
    type("/usage");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This chat used 1.2M in (1.2M cached), 40K out, about $3.10 at API prices (an estimate).",
    );
    expect(box()).toHaveValue("");
    type("/cost");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This chat used",
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("answers /context, and says when there is no reading yet", async () => {
    const first = setup({ usage: USAGE });
    type("/context");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Context: 84K of 200K (42%) in use.",
    );
    first.unmount();
    const { onSubmit } = setup({ usage: null });
    type("/context");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No context reading yet",
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("opens the box's own pickers for /model and /effort", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const openModel = vi.fn();
    const openEffort = vi.fn();
    render(
      <ComposerHelpContext.Provider
        value={{ draftKey: "t1", vendor: "codex", cwd: "/w" }}
      >
        <ReplyBox
          placeholder="Message Claude Code…"
          label="Send"
          hint={null}
          busy={false}
          onSubmit={onSubmit}
          controls={[
            {
              key: "model",
              priority: 100,
              pinned: true,
              node: (
                <button
                  type="button"
                  data-composer-picker="model"
                  onClick={openModel}
                >
                  Model
                </button>
              ),
            },
            {
              key: "effort",
              priority: 20,
              node: (
                <button
                  type="button"
                  data-composer-picker="effort"
                  onClick={openEffort}
                >
                  Effort
                </button>
              ),
            },
          ]}
        />
      </ComposerHelpContext.Provider>,
    );
    type("/model");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(openModel).toHaveBeenCalledOnce());
    type("/eff");
    fireEvent.click(await screen.findByRole("option", { name: /\/effort/ }));
    await waitFor(() => expect(openEffort).toHaveBeenCalledOnce());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(box()).toHaveValue("");
  });

  it("sends a command of the person's own that has a built-in's name, and lists it once", async () => {
    bridge.moreCommands = [
      { name: "usage", scope: "project", description: "Our billing report" },
    ];
    const { onSubmit } = setup({ usage: USAGE });
    type("/usa");
    await screen.findByRole("option", { name: /Our billing report/ });
    expect(
      optionNames().filter((name) => name.startsWith("/usage")),
    ).toHaveLength(1);
    type("/usage");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/usage"));
  });
});

describe("the box's @ files", () => {
  it("lists the folder's files and puts the picked path in", async () => {
    setup();
    type("fix @car");
    expect(
      await screen.findByRole("option", { name: "src/cart.ts" }),
    ).toBeVisible();
    expect(bridge.fileCalls).toEqual([{ cwd: "/w" }]);
    fireEvent.keyDown(box(), { key: "Tab" });
    expect(box()).toHaveValue("fix @src/cart.ts ");
  });

  it("says why there is nothing to pick", async () => {
    setup();
    type("@zzz");
    expect(await screen.findByText("No file matches.")).toBeVisible();
  });

  it("needs a folder", async () => {
    setup({ cwd: null });
    type("@");
    expect(
      await screen.findByText("Pick a folder to mention its files."),
    ).toBeVisible();
  });
});

describe("drafts", () => {
  it("keeps unsent words per chat and brings them back", () => {
    const first = setup();
    type("half a thought");
    first.unmount();
    expect(readDraft("t1")).toBe("half a thought");
    setup();
    expect(box()).toHaveValue("half a thought");
  });

  it("forgets the draft once the words are sent", async () => {
    setup();
    type("send me");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(box()).toHaveValue(""));
    expect(readDraft("t1")).toBe("");
  });

  it("forgets the kept draft before the send is handed on, so a box the send swaps in starts empty", async () => {
    const { onSubmit } = setup();
    let keptAtSend: string | null = null;
    onSubmit.mockImplementation(() => {
      keptAtSend = readDraft("t1");
      return Promise.resolve(true);
    });
    type("they look ai slop");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(keptAtSend).toBe("");
  });

  it("keeps the words when the send is refused", async () => {
    const { onSubmit } = setup();
    onSubmit.mockResolvedValue(false);
    type("try again later");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(box()).toHaveValue("try again later"));
    expect(readDraft("t1")).toBe("try again later");
  });

  it("keeps nothing without a key, and nothing empty", () => {
    writeDraft(null, "x");
    writeDraft("t2", "   ");
    expect(readDraft(null)).toBe("");
    expect(window.localStorage.length).toBe(0);
    act(() => undefined);
  });
});
