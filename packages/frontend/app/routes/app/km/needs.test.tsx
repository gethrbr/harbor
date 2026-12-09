// To fix, against the shared fixtures: one decision at a time, the keys, the
// apply path through the server and the Harbor app's bridge, "Let me pick",
// and the all-clear reward. The old `/needs` and `/overview` open To fix.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KIND_LABELS } from "@/components/km/model";
import { PAGE_CARD } from "@/components/km/page-frame";
import { useDecisions } from "@/components/km/session-store";
import { fakeApi, fixtures, renderAt } from "@/components/km/test-kit";
import {
  FINDING_KINDS,
  type Finding,
  type HarborBridge,
} from "@/lib/api/knowledge-contract";

import MovedRoute from "./moved";
import NeedsRedirect from "./needs";
import OverviewRoute from "./setup";

const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));
vi.mock("sonner", () => ({ toast: hoisted.toast }));

function installBridge(applyOk = true): HarborBridge {
  const bridge: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () =>
      applyOk
        ? { ok: true }
        : { ok: false, error: "CLAUDE.md changed on disk" },
    ),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
  };
  window.harbor = bridge;
  return bridge;
}

function press(key: string): void {
  fireEvent.keyDown(document.body, { key });
}

/**
 * Overview with the pane open on a card: the first one in the queue's order
 * unless the path names one. Overview opens with no pane, so a test that
 * works a card opens it as a link does.
 */
async function openNeeds(
  mode: "multi" | "solo" = "multi",
  given?: string,
): Promise<void> {
  const first = fixtures
    .findings(mode)
    .find((f) => f.status !== "skipped" && f.status === "open");
  const path = given ?? `/fix?finding=${first?.id ?? ""}`;
  api().story = mode;
  renderAt(path, [
    { path: "/fix", element: <OverviewRoute /> },
    { path: "/needs", element: <NeedsRedirect /> },
    { path: "/overview", element: <MovedRoute /> },
  ]);
  await screen.findByRole("radiogroup", { name: "Choices" });
}

/** The page's one line of numbers, under the bar. */
const verdict = (): string =>
  screen.getByText(/things? to fix|All good/).textContent ?? "";

/** The open card, in the pane beside the list. */
const pane = (): HTMLElement =>
  screen.getByRole("region", { name: "Decision" });

const question = (): string =>
  within(pane()).getByRole("heading", { level: 2 }).textContent ?? "";

const posts = (): { url: string; body?: unknown }[] =>
  api().calls.filter((c) => c.method === "post");

// The queue runs in the cards' order, worst first (`harmRank`): the broken
// rule, then the disagreement, then the rules only some agents read. The
// pages open on the disagreement, the server's first, so it is "2 of 8".
const CONFLICT = /^Your agents disagree on how to run tests/;
const BROKEN = /^Claude Code and Cursor ran npm install 4 times/;
const SHARE = /^They are written where only some of your agents look/;

beforeEach(() => {
  hoisted.api = fakeApi();
  useDecisions.setState({ done: new Set(), applied: new Map(), last: null });
  vi.clearAllMocks();
});

afterEach(() => {
  delete window.harbor;
});

describe("Needs you", () => {
  it("shows one decision with its evidence and its choices, the suggested one picked", async () => {
    await openNeeds();
    expect(question()).toMatch(CONFLICT);
    expect(screen.getByText("2 of 8")).toBeInTheDocument();
    expect(verdict()).toMatch(/8 things to fix/);
    const choices = screen.getAllByRole("radio");
    expect(choices).toHaveLength(3);
    expect(choices[0]).toHaveAttribute("aria-checked", "true");
  });

  it("1 2 3 choose, J and K move, S skips", async () => {
    await openNeeds();
    press("2");
    expect(screen.getAllByRole("radio")[1]).toHaveAttribute(
      "aria-checked",
      "true",
    );
    press("j");
    await waitFor(() => expect(question()).toMatch(SHARE));
    press("k");
    await waitFor(() => expect(question()).toMatch(CONFLICT));
    press("s");
    await waitFor(() => expect(question()).toMatch(SHARE));
    expect(posts()).toEqual([
      {
        method: "post",
        url: "/knowledge/findings/conflict-tests/skip",
        body: { skipped: true },
      },
    ]);
  });

  // Skip used to only move the pane, so the card stayed and the count did
  // not move (Roei, 2026-12-09). It leaves the list on the server now.
  it("Skip takes the card off the list and the count drops; Undo in the toast puts it back", async () => {
    await openNeeds();
    expect(screen.getByText("2 of 8")).toBeInTheDocument();
    fireEvent.click(within(pane()).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(question()).toMatch(SHARE));
    expect(screen.getByText("2 of 7")).toBeInTheDocument();
    await waitFor(() => expect(verdict()).toMatch(/7 things to fix/));
    // Still off after the list is read again from the server.
    await waitFor(() =>
      expect(
        api().calls.filter(
          (c) => c.method === "get" && c.url === "/knowledge/findings",
        ).length,
      ).toBeGreaterThan(1),
    );
    expect(screen.getByText("2 of 7")).toBeInTheDocument();
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Skipped",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
    const [, options] = hoisted.toast.success.mock.calls.at(-1) as [
      string,
      { action: { onClick: () => void } },
    ];
    options.action.onClick();
    await waitFor(() => expect(question()).toMatch(CONFLICT));
    expect(screen.getByText("2 of 8")).toBeInTheDocument();
    expect(posts().at(-1)).toMatchObject({
      url: "/knowledge/findings/conflict-tests/skip",
      body: { skipped: false },
    });
  });

  it("applies a Harbor-side choice: decision, then applied, then the next card, and the counter ticks down", async () => {
    await openNeeds();
    press("k");
    await waitFor(() => expect(question()).toMatch(BROKEN));
    press("Enter");
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[0]).toMatchObject({
      url: "/knowledge/findings/broken-npm-install/decision",
      body: { optionId: "block" },
    });
    expect(posts()[1]).toMatchObject({
      url: "/knowledge/findings/broken-npm-install/applied",
      body: { ok: true },
    });
    await waitFor(() => expect(question()).toMatch(CONFLICT));
    expect(hoisted.toast.success).toHaveBeenCalledWith(
      "Done",
      expect.objectContaining({
        id: "km-decision",
        description: "You chose: Block npm install",
        // A block is listed in Blocked commands, so the toast links there.
        cancel: expect.objectContaining({
          label: "See it in Blocked commands",
        }),
      }),
    );
    await waitFor(() => expect(verdict()).toMatch(/7 things to fix/));
    expect(useDecisions.getState().last).toMatchObject({
      findingId: "broken-npm-install",
      historyId: "h-broken-npm-install",
      wroteFiles: false,
    });
  });

  it("a fixed thing turns into a green done row with its own Undo, which brings it back", async () => {
    await openNeeds();
    press("k");
    await waitFor(() => expect(question()).toMatch(BROKEN));
    press("Enter");
    await waitFor(() => expect(verdict()).toMatch(/7 things to fix/));
    const list = screen.getByRole("list", { name: "Things to fix" });
    expect(within(list).getByText("Block npm install")).toBeInTheDocument();
    fireEvent.click(
      within(list).getByRole("button", { name: "Undo: Block npm install" }),
    );
    await waitFor(() =>
      expect(
        api().calls.some(
          (c) => c.url === "/knowledge/history/h-broken-npm-install/undo",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(verdict()).toMatch(/8 things to fix/));
    expect(
      within(list).queryByRole("button", { name: /^Undo:/ }),
    ).not.toBeInTheDocument();
  });

  it("each card names its group in plain words", async () => {
    await openNeeds();
    const list = screen.getByRole("list", { name: "Things to fix" });
    expect(
      within(list).getByText(/^Rules your agents ignore/),
    ).toBeInTheDocument();
  });

  it("a choice that edits files is turned off without the desktop app, and writes nothing", async () => {
    await openNeeds();
    expect(
      within(pane()).getByRole("button", { name: /^Use vitest/ }),
    ).toBeDisabled();
    press("Enter");
    expect(hoisted.toast.error).toHaveBeenCalledWith(
      "Needs the desktop app",
      expect.objectContaining({
        description: expect.stringContaining("Harbor desktop app"),
      }),
    );
    expect(posts()).toHaveLength(0);
    // The choice that edits no file applies in a plain browser.
    press("3");
    expect(
      within(pane()).getByRole("button", { name: /^Keep both/ }),
    ).toBeInTheDocument();
  });

  it("the confirm button names the chosen option, and is never red", async () => {
    await openNeeds();
    press("k");
    await waitFor(() => expect(question()).toMatch(BROKEN));
    const radios = screen.getAllByRole("radio");
    // Each choice leads with its meaning mark: block, ask, keep (grey shapes).
    expect(
      radios.map((r) =>
        r.querySelector("[data-meaning]")?.getAttribute("data-meaning"),
      ),
    ).toEqual(["stop", "ask", "plain"]);
    const block = within(pane()).getByRole("button", {
      name: /^Block npm install/,
    });
    expect(block.className.split(/\s+/)).toContain("bg-primary");
    expect(block.className.split(/\s+/)).not.toContain("bg-destructive");
    press("2");
    const ask = within(pane()).getByRole("button", { name: /^Ask me first/ });
    expect(ask.className.split(/\s+/)).toContain("bg-primary");
    expect(ask.className.split(/\s+/)).not.toContain("bg-destructive");
    // "Suggested" is a quiet neutral tag, not a coloured badge.
    expect(screen.getByText("Suggested").className).toContain(
      "text-text-tertiary",
    );
  });

  it("with the Harbor app, the file changes go through window.harbor.applyChanges", async () => {
    const bridge = installBridge();
    await openNeeds();
    press("Enter");
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      expect.objectContaining({
        type: "file-edit",
        path: "/Users/dev/code/shop-web/.github/copilot-instructions.md",
      }),
    ]);
    expect(posts()[1].body).toEqual({ ok: true });
    expect(useDecisions.getState().last?.wroteFiles).toBe(true);
    // The fix moment: the other side rewrites to the kept words, then both
    // become one box that says who changed, then the next card.
    expect(
      await screen.findByRole("region", { name: "Putting it right" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Copilot now says vitest too"),
    ).toBeInTheDocument();
    await waitFor(() => expect(question()).toMatch(SHARE), { timeout: 2500 });
  });

  it("a refused write is reported to the server and the card stays open", async () => {
    installBridge(false);
    await openNeeds();
    press("Enter");
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body).toEqual({
      ok: false,
      error: "CLAUDE.md changed on disk",
    });
    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        "That choice was not applied",
        expect.objectContaining({
          description: expect.stringContaining("CLAUDE.md changed on disk"),
        }),
      ),
    );
    expect(question()).toMatch(CONFLICT);
    expect(useDecisions.getState().done.size).toBe(0);
  });

  it("Cancel in the diff dialog: no error toast, and the card stays open", async () => {
    const bridge = installBridge();
    vi.mocked(bridge.applyChanges).mockResolvedValue({
      ok: false,
      cancelled: true,
      error: "Nothing was changed: you chose Cancel.",
    });
    await openNeeds();
    press("Enter");
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body).toEqual({
      ok: false,
      error: "Nothing was changed: you chose Cancel.",
    });
    expect(hoisted.toast.error).not.toHaveBeenCalled();
    expect(question()).toMatch(CONFLICT);
    expect(useDecisions.getState().done.size).toBe(0);
  });

  it("Let me pick: tick some rules, and only their ids are sent", async () => {
    await openNeeds("multi", "/needs?finding=share-shop-web");
    expect(question()).toMatch(SHARE);
    const shareEvidence =
      fixtures.findings("multi").find((f) => f.id === "share-shop-web")
        ?.evidence ?? [];
    // A long list starts short.
    expect(
      within(pane()).getByRole("button", {
        name: `Show all ${shareEvidence.length}`,
      }),
    ).toBeInTheDocument();
    press("2");
    expect(
      within(pane()).getByRole("button", { name: /^Pick some first/ }),
    ).toBeDisabled();
    const boxes = screen.getAllByRole("checkbox");
    // One box per rule Harbor can send.
    expect(boxes.length).toBeGreaterThan(2);
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[2]);
    fireEvent.click(
      within(pane()).getByRole("button", { name: /^Send these 2/ }),
    );
    await waitFor(() => expect(posts()).toHaveLength(2));
    const evidence =
      fixtures.findings("multi").find((f) => f.id === "share-shop-web")
        ?.evidence ?? [];
    const items = fixtures.views("multi").items;
    const idOf = (at: number): string | undefined =>
      items.find(
        (i) =>
          i.source.path === evidence[at]?.path &&
          i.source.line === evidence[at]?.line,
      )?.id;
    expect(posts()[0]).toMatchObject({
      url: "/knowledge/findings/share-shop-web/decision",
      body: { optionId: "pick", itemIds: [idOf(0), idOf(2)] },
    });
    // It ticks through a long list of rules: give it room on a busy machine.
  }, 15_000);

  it("clearing the last one shows the all-clear, with the before and after", async () => {
    const all = fixtures.findings("solo").map((f) => f.id);
    useDecisions.setState({
      done: new Set(all.filter((id) => id !== "learned-prices")),
      last: null,
    });
    await openNeeds("solo", "/fix?finding=learned-prices");
    await waitFor(() => expect(question()).toMatch(/hardcode/i));
    press("Enter");
    expect(
      await screen.findByRole("heading", { name: "Everything agrees now" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Fixed just now").nextElementSibling,
    ).toHaveTextContent(String(all.length));
    expect(
      within(pane()).getByRole("button", { name: "See what your AI knows" }),
    ).toBeInTheDocument();
  });

  it("with one agent, nothing about other agents shows", async () => {
    await openNeeds("solo");
    expect(verdict()).toMatch(
      `${fixtures.findings("solo").length} things to fix`,
    );
    expect(screen.queryByText(/Copilot|Codex|Cursor/)).not.toBeInTheDocument();
  });

  it("a disagreement asks in plain words, and its quoted lines sit in the choices", async () => {
    await openNeeds();
    expect(question()).toBe(
      "Your agents disagree on how to run tests. Which is right?",
    );
    const [first, second] = screen.getAllByRole("radio");
    expect(first).toHaveTextContent("Tests run on vitest: pnpm test");
    expect(first).toHaveTextContent("Claude Code");
    expect(first).toHaveTextContent("Suggested");
    expect(second).toHaveTextContent("Run the tests with jest: npm run test");
    expect(second).toHaveTextContent("Copilot");
    // Line numbers and file names wait behind Show details.
    expect(screen.queryByText(/line 12/)).not.toBeInTheDocument();
  });

  it("leads with a plain verdict and one card per kind, most harmful first, with no pane", async () => {
    api().story = "multi";
    renderAt("/fix", [{ path: "/fix", element: <OverviewRoute /> }]);
    const cards = within(
      await screen.findByRole("list", { name: "Things to fix" }),
    ).getAllByRole("listitem");
    expect(verdict()).toBe("8 things to fix, in 8 groups. Worst first.");
    // The bar names the page and explains it: the body repeats neither. The
    // only other headings name the two tables under the list, always shown.
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual(["Your agents", "Place by place"]);
    expect(screen.getAllByRole("heading")).toHaveLength(3);
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expect(screen.queryByText(/Harbor checks what/)).toBeNull();
    // A rule agents break comes before one they disagree on.
    expect(cards[0]).toHaveTextContent(/npm install/);
    // Every group shows: a short list folds nothing away.
    expect(cards).toHaveLength(8);
    expect(screen.queryByRole("button", { name: /^Show \d+ more/ })).toBeNull();
    // Each group is its own card, a gap apart: an edge all round, rounded
    // corners, and no hairline joining it to the next.
    expect(screen.getByRole("list", { name: "Things to fix" })).toHaveClass(
      "grid",
      "gap-3",
    );
    for (const card of cards) {
      expect(card).toHaveClass(...PAGE_CARD.split(" "));
      expect(card).not.toHaveClass("border-b");
    }
    // No hash ids and no group names on the surface; no pane until asked.
    expect(screen.queryByText(/#[0-9a-z]{6}/)).toBeNull();
    expect(screen.queryByRole("region", { name: "Decision" })).toBeNull();
    // The first card's button is the page's one main step.
    const fix = within(cards[0]!).getByRole("button", {
      name: "Block npm install",
    });
    expect(fix.className.split(/\s+/)).toContain("bg-primary");
    // It is the only one: every other row's fix is quiet.
    for (const card of cards.slice(1)) {
      const buttons = within(card).getAllByRole("button");
      expect(buttons.at(-1)?.className.split(/\s+/)).not.toContain(
        "bg-primary",
      );
    }
    // Clicking the card opens it in the pane, to see why first.
    fireEvent.click(within(cards[0]!).getAllByRole("button")[0]!);
    await waitFor(() => expect(question()).toMatch(BROKEN));
    expect(posts()).toHaveLength(0);
  });

  it("a list of more than ten groups folds the rest behind one button", async () => {
    const base = fixtures.findings("multi").find((f) => f.kind === "double");
    if (!base) throw new Error("the fixtures have no double finding");
    const kinds = FINDING_KINDS.filter((k) => k !== "broken").slice(0, 12);
    const many: Finding[] = kinds.map((kind) => ({
      ...base,
      id: `many-${kind}`,
      kind,
    }));
    hoisted.api = fakeApi({ findings: () => many });
    renderAt("/fix", [{ path: "/fix", element: <OverviewRoute /> }]);
    const list = await screen.findByRole("list", { name: "Things to fix" });
    expect(verdict()).toBe("12 things to fix, in 12 groups. Worst first.");
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more groups" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(12);
  });

  it("a card's button applies its suggested fix at once", async () => {
    api().story = "multi";
    renderAt("/fix", [{ path: "/fix", element: <OverviewRoute /> }]);
    const list = await screen.findByRole("list", { name: "Things to fix" });
    fireEvent.click(
      within(list).getByRole("button", { name: "Block npm install" }),
    );
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[0]).toMatchObject({
      url: "/knowledge/findings/broken-npm-install/decision",
      body: { optionId: "block" },
    });
    await waitFor(() => expect(verdict()).toMatch(/7 things to fix/));
  });

  it("shows no key hints, even after a key is used", async () => {
    await openNeeds();
    press("j");
    expect(screen.queryByText("move")).not.toBeInTheDocument();
    expect(screen.queryByText("↵")).not.toBeInTheDocument();
    expect(document.querySelector("kbd")).toBeNull();
  });

  it("a share card shows who misses each rule as helper chips", async () => {
    await openNeeds("multi", "/needs?finding=share-shop-web");
    const first = screen.getByText(
      "Use pnpm. Never run npm install in this repo.",
    ).parentElement?.parentElement;
    expect(first).toHaveTextContent(/Codex.*Copilot/);
    expect(first).not.toHaveTextContent("never see it");
  });

  it("a rule that keeps being ignored says how often and when, with the runs behind Show details", async () => {
    await openNeeds("multi", "/needs?finding=broken-npm-install");
    expect(
      // The server's total, not a count of the runs the card carries.
      screen.getByText(/^Ran 4 times in \d+ past chats? \(latest Dec 4\)$/),
    ).toBeInTheDocument();
    // The runs, and never the branch they were on.
    expect(screen.queryByText("npm install stripe")).not.toBeInTheDocument();
    expect(screen.queryByText(/fix\/yearly-price/)).not.toBeInTheDocument();
    fireEvent.click(
      within(pane()).getByRole("button", { name: /Show details/ }),
    );
    expect(await screen.findByText("npm install stripe")).toBeInTheDocument();
    expect(screen.getAllByText("Claude Code, Dec 4").length).toBeGreaterThan(0);
    expect(screen.queryByText(/fix\/yearly-price/)).not.toBeInTheDocument();
  });
});

describe("Needs you: what an agent never reads, or reads only part of", () => {
  const AGENTS = "/Users/dev/code/shop-api/AGENTS.md";
  const CLAUDE = "/Users/dev/code/shop-api/CLAUDE.md";

  const missed: Finding = {
    id: "missed-1",
    kind: "missed",
    repoId: "shop-api",
    short: "Claude Code never reads the 2 rules in shop-api's AGENTS.md",
    question:
      "Claude Code skips an AGENTS.md when a CLAUDE file is in its folder or one above, as here. Make a CLAUDE.md beside it that brings in AGENTS.md, so Claude follows the 2 rules too?",
    why: "Your other agents follow them, but Claude Code never sees them.",
    evidence: [
      { text: "Use pnpm", path: AGENTS, line: 3, loadedBy: ["codex"] },
    ],
    proof: null,
    thinker: null,
    options: [
      {
        id: "import",
        label: "Make Claude read AGENTS.md",
        detail: "Makes CLAUDE.md with one line, @AGENTS.md.",
        suggested: true,
        changes: [{ type: "file-create", path: CLAUDE, text: "@AGENTS.md\n" }],
      },
      {
        id: "keep",
        label: "Leave it",
        detail: "Change nothing.",
        suggested: false,
        changes: [{ type: "none" }],
      },
    ],
    status: "open",
  };

  const cut: Finding = {
    id: "cut-1",
    kind: "cut",
    repoId: "shop-api",
    short: "Codex never reads the last 3 rules in shop-api's AGENTS.md",
    question:
      "shop-api's AGENTS.md is 40 KiB, and Codex reads only the first 32 KiB. Shorten it so every rule fits?",
    why: "Codex stops reading project rules at 32 KiB.",
    evidence: [
      {
        text: "Never push to main",
        path: AGENTS,
        line: 400,
        loadedBy: ["codex"],
        note: "Codex reads only the first 32 KiB of AGENTS.md; this rule is past it",
        bad: true,
      },
    ],
    proof: null,
    thinker: null,
    options: [
      {
        id: "open",
        label: "Open AGENTS.md",
        detail: "Shorten it by hand.",
        suggested: true,
        changes: [{ type: "none" }],
        open: AGENTS,
      },
      {
        id: "keep",
        label: "Leave it",
        detail: "Change nothing.",
        suggested: false,
        changes: [{ type: "none" }],
      },
    ],
    status: "open",
  };

  it("Make Claude read AGENTS.md makes the CLAUDE.md through the Harbor app", async () => {
    hoisted.api = fakeApi({ findings: (list) => [missed, ...list] });
    const bridge = installBridge();
    await openNeeds("multi", "/fix?finding=missed-1");
    expect(question()).toMatch(
      /^Claude Code skips an AGENTS.md when a CLAUDE file/,
    );
    expect(screen.getAllByText(KIND_LABELS.missed).length).toBeGreaterThan(0);
    expect(
      within(pane()).getByRole("button", {
        name: /^Make Claude read AGENTS.md/,
      }),
    ).toBeInTheDocument();
    press("Enter");
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      { type: "file-create", path: CLAUDE, text: "@AGENTS.md\n" },
    ]);
    expect(useDecisions.getState().last?.wroteFiles).toBe(true);
  });

  it("Open AGENTS.md opens the file, decides nothing, and the card stays", async () => {
    hoisted.api = fakeApi({ findings: (list) => [cut, ...list] });
    const bridge = installBridge();
    await openNeeds("multi", "/fix?finding=cut-1");
    expect(question()).toMatch(/Codex reads only the first 32 KiB/);
    expect(
      screen.getByText(
        "Codex reads only the first 32 KiB of AGENTS.md; this rule is past it",
      ),
    ).toBeInTheDocument();
    press("Enter");
    expect(bridge.openPath).toHaveBeenCalledWith(AGENTS);
    expect(posts()).toHaveLength(0);
    expect(question()).toMatch(/Codex reads only the first 32 KiB/);
  });

  it("without the Harbor app, Open says where it works and opens nothing", async () => {
    hoisted.api = fakeApi({ findings: (list) => [cut, ...list] });
    await openNeeds("multi", "/fix?finding=cut-1");
    press("Enter");
    expect(hoisted.toast.error).toHaveBeenCalledWith(
      "Needs the desktop app",
      expect.objectContaining({
        description: expect.stringContaining("Harbor desktop app"),
      }),
    );
    expect(posts()).toHaveLength(0);
  });
});

describe("Needs you: skills you never use", () => {
  const skillPath = (name: string): string =>
    `/Users/dev/skills/${name}/SKILL.md`;
  const names = ["alpha-notes", "beta-notes", "gamma-notes"];
  const setting = (value: "off" | "name-only") =>
    names.map((name) => ({
      type: "skill-setting" as const,
      path: "/Users/dev/settings.json",
      skill: name,
      value,
      before: null,
    }));
  const skills: Finding = {
    id: "cost-skills",
    kind: "cost",
    repoId: null,
    short: "3 skills not used in 30 days",
    question:
      "You used 1 of your 4 skills in the last 30 days. Turn off the other 3?",
    why: "Claude Code has room to describe only some of your skills, so it drops the ones you use least.",
    evidence: names.map((name, i) => ({
      text: name,
      path: skillPath(name),
      line: null,
      loadedBy: ["claude"],
      note: i === 2 ? "shop-web" : "All projects",
    })),
    proof: "None of them was used in the last 30 days.",
    thinker: null,
    options: [
      {
        id: "off",
        label: "Turn them off",
        detail: "Claude Code stops listing them.",
        suggested: true,
        changes: setting("off"),
      },
      {
        id: "name-only",
        label: "Keep only their names",
        detail: "Claude Code lists their names only.",
        suggested: false,
        changes: setting("name-only"),
      },
      {
        id: "keep",
        label: "Leave them on",
        detail: "Change nothing.",
        suggested: false,
        changes: [{ type: "none" }],
      },
    ],
    status: "open",
  };

  const SKILLS_AT = "/fix?finding=cost-skills";

  beforeEach(() => {
    hoisted.api = fakeApi({ findings: (list) => [skills, ...list] });
  });

  it("names the card for what it is and lists each skill on its own row, with where it applies", async () => {
    await openNeeds("multi", SKILLS_AT);
    expect(question()).toMatch(/Turn off the other 3/);
    const row = screen.getByRole("checkbox", { name: "gamma-notes" });
    expect(row).toBeChecked();
    expect(row.closest("label")).toHaveTextContent(
      "gamma-notesshop-webNot used",
    );
    expect(screen.getByText("3 of 3 picked")).toBeInTheDocument();
  });

  it("changes only the skills left ticked, and select all ticks or clears them all", async () => {
    installBridge();
    await openNeeds("multi", SKILLS_AT);
    fireEvent.click(screen.getByRole("checkbox", { name: "beta-notes" }));
    expect(screen.getByText("2 of 3 picked")).toBeInTheDocument();
    expect(
      within(pane()).getByRole("button", { name: /^Turn them off: 2 of 3/ }),
    ).toBeInTheDocument();

    const all = screen.getByRole("checkbox", { name: "Select all skills" });
    fireEvent.click(all);
    expect(screen.getByText("3 of 3 picked")).toBeInTheDocument();
    fireEvent.click(all);
    expect(screen.getByText("0 of 3 picked")).toBeInTheDocument();
    expect(
      within(pane()).getByRole("button", { name: /^Pick some first/ }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "alpha-notes" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "gamma-notes" }));
    press("Enter");
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(posts()[0]).toMatchObject({
      url: "/knowledge/findings/cost-skills/decision",
      body: {
        optionId: "off",
        itemIds: [skillPath("alpha-notes"), skillPath("gamma-notes")],
      },
    });
  });

  it("with every skill ticked, the choice is the whole card", async () => {
    installBridge();
    await openNeeds("multi", SKILLS_AT);
    press("Enter");
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(posts()[0]).toMatchObject({
      url: "/knowledge/findings/cost-skills/decision",
      body: { optionId: "off" },
    });
    expect(posts()[0]?.body).not.toHaveProperty("itemIds");
  });
});

describe("Needs you: moving between cards", () => {
  it("swaps the card at once, with no empty pane between them", async () => {
    await openNeeds();
    press("j");
    // No waitFor: the next card is there in the same render.
    expect(question()).toMatch(SHARE);
    expect(within(pane()).getAllByRole("heading", { level: 2 })).toHaveLength(
      1,
    );
  });

  it("with nothing to decide but agents that miss rules, says so instead of All good, with no pane", async () => {
    hoisted.api = fakeApi({ findings: () => [] });
    renderAt("/fix", [{ path: "/fix", element: <OverviewRoute /> }]);
    // The fixture's agents miss rules in the table below, so the line must
    // not say All good over amber rows (Roei, 2026-12-09).
    expect(
      await screen.findByText(
        "All 4 of your agents miss some of your rules. See where below.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/All good/)).toBeNull();
    expect(screen.queryByRole("list", { name: "Things to fix" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Decision" })).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    // What each agent reads is always shown, with no link to open it.
    expect(
      screen.queryByRole("button", { name: "See what each agent reads" }),
    ).toBeNull();
    expect(
      screen.getByRole("list", { name: "Your agents" }),
    ).toBeInTheDocument();
  });

  it("an agent that misses rules gets its fix on its Overview row (F5)", async () => {
    await openNeeds();
    const rows = within(screen.getByRole("list", { name: "Your agents" }));
    const give = rows.getAllByRole("link", {
      name: /^Give .+ what it misses$/,
    });
    expect(give.length).toBeGreaterThan(0);
    const href = give[0]?.getAttribute("href") ?? "";
    expect(href).toMatch(/^\/fix\?finding=/);
    // Followed on the page, it opens that card in the pane.
    fireEvent.click(give[0] as HTMLElement);
    const id = decodeURIComponent(href.split("finding=")[1] ?? "");
    const target = fixtures.findings("multi").find((f) => f.id === id);
    await waitFor(() => expect(question()).toBe(target?.question ?? "missing"));
  });

  it("an old /needs link opens To fix on the same card", async () => {
    await openNeeds("multi", "/needs?finding=broken-npm-install");
    expect(question()).toMatch(BROKEN);
    // The verdict leads the page.
    expect(verdict()).toMatch(/things to fix/);
  });

  it("an old /overview link opens To fix on the same card", async () => {
    await openNeeds("multi", "/overview?finding=broken-npm-install");
    expect(question()).toMatch(BROKEN);
    expect(verdict()).toMatch(/things to fix/);
  });

  it("inside the desktop app, nothing says it needs the desktop app", async () => {
    installBridge();
    await openNeeds();
    expect(screen.queryByText(/desktop app/)).not.toBeInTheDocument();
  });
});
