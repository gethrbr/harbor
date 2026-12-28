// `/knowledge`, What your agents know, as a manager: the filters, the search,
// New rule, "Who gets it" with Give it, edits, moves, removals and the pick
// of many, in both modes. Every write runs on S2's item routes: Harbor's side
// alone, or through the Harbor app, reported to /applied, with Undo.
import { cloneElement } from "react";

import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useFirstLookSeen } from "@/components/km/first-look-seen";
import { FILE_CHANGED } from "@/components/km/item-writes";
import { KnowledgeManagerNav } from "@/components/km/km-nav";
import { inType } from "@/components/km/manager";
import { usePickedProject } from "@/components/km/picked-project";
import { fakeApi, fixtures, renderAt } from "@/components/km/test-kit";
import { AppHeaderBar } from "@/components/navigation/app-header-bar";
import type {
  HarborBridge,
  ItemRelocateBody,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { setTestViewportHeight } from "@/lib/test-viewport";

import KnowledgeRoute, { meta } from "./knowledge";
import MapRoute from "./map";

const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
    delete: (...args: Parameters<Api["delete"]>) => api().delete(...args),
  },
}));

vi.mock("sonner", () => ({ toast: hoisted.toast }));

// The Graph view (`?view=graph`) is `KgGraphView`, which asks for the phone
// breakpoint and a 2D context; jsdom has neither.
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
HTMLCanvasElement.prototype.getContext = (() =>
  null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
// The header bar watches a scroll sentinel; jsdom does not scroll.
vi.mock("@/hooks/use-scroll-edge", () => ({
  useScrollEdge: () => () => {},
}));

// Each test renders all the fixture rules in jsdom; on a busy machine that
// alone can pass the 5 s default.
vi.setConfig({ testTimeout: 15_000 });

// The real sidebar needs the shell's provider and storage; its rows are enough.
vi.mock("@/components/ui/sidebar", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    SidebarGroup: Pass,
    SidebarGroupLabel: Pass,
    SidebarMenu: Pass,
    SidebarMenuItem: Pass,
    SidebarMenuButton: ({
      children,
      asChild,
      isActive,
      ...props
    }: {
      children: React.ReactElement<Record<string, unknown>>;
      asChild?: boolean;
      isActive?: boolean;
    }) =>
      asChild ? (
        cloneElement(children, { ...props, "data-active": isActive })
      ) : (
        <button type="button">{children}</button>
      ),
    // The header bar's toggle, drawn while no sidebar provider is above it.
    SidebarTrigger: () => null,
    useSidebarOptional: () => null,
  };
});

/** The sidebar and the header bar, whose tabs are Memory's pages, beside the page. */
function open(path = "/knowledge"): void {
  const [at, rawQuery = ""] = path.split("?");
  const params = new URLSearchParams(rawQuery);
  if (
    at === "/knowledge" &&
    !params.has("view") &&
    params.get("type") !== "skills"
  ) {
    params.set("view", "table");
  }
  const full = params.toString() ? `${at}?${params.toString()}` : at;
  const screen = (page: React.ReactElement): React.ReactElement => (
    <>
      <AppHeaderBar />
      <nav aria-label="Sidebar">
        <KnowledgeManagerNav />
      </nav>
      {page}
    </>
  );
  renderAt(full, [{ path: at, element: screen(<KnowledgeRoute />) }]);
}

function fakeBridge(over: Partial<HarborBridge> = {}): HarborBridge {
  const bridge: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
    ...over,
  };
  window.harbor = bridge;
  return bridge;
}

beforeEach(() => {
  // The sidebar remembers the picked project for the whole app; each test
  // starts on All projects, as a fresh app does.
  usePickedProject.setState({ project: null });
  // Radix Select asks for these; jsdom has neither.
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  HTMLElement.prototype.scrollIntoView = (): void => {};
  hoisted.api = fakeApi();
  hoisted.toast.success.mockClear();
  hoisted.toast.error.mockClear();
});

afterEach(() => {
  delete window.harbor;
});

const PNPM = "Use pnpm. Never run npm install in this repo.";
const VITEST = "Tests run on vitest: pnpm test";
const SNAPSHOT = "Snapshot tests are not allowed";
const PLAIN = "Write in plain words; one idea per sentence";
const SHOP_WEB = "/Users/dev/code/shop-web";

const itemId = (text: string): string =>
  fixtures.views("multi").items.find((i) => i.text === text)?.id ?? "";

// Role queries over the whole screen are slow in jsdom, so the regions are
// found by their labels and the queries run inside them.
/** The project list sits in the Graph's settings menu, off the graph. */
const projectsLegend = async (): Promise<HTMLElement> => {
  const open = document.querySelector<HTMLElement>('[aria-label="Projects"]');
  if (open) return open;
  const graph = await waitFor(() => region('section[aria-label="Graph"]'));
  fireEvent.click(
    within(graph).getByRole("button", { name: "Graph settings" }),
  );
  return waitFor(() => region('[aria-label="Projects"]'));
};
const region = (selector: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`no ${selector}`);
  return found;
};
const panel = (): HTMLElement => region("aside[data-peek]");
const pickedPanel = (): HTMLElement =>
  region('aside[aria-label="Picked rules"]');
const pickBar = (): HTMLElement => region('[role="toolbar"]');

/** Removing asks first: press the red confirm in its dialog. */
async function confirmRemove(name: string): Promise<HTMLElement> {
  const dialog = await screen.findByRole("alertdialog");
  const button = within(dialog).getByRole("button", { name });
  fireEvent.click(button);
  return button;
}

/** The server's list, plus made-up rules (each from a fixture rule), from `when()` on. */
const withMoreRules = (
  extra: () => KnowledgeItemView[],
  when: () => boolean = () => true,
): void => {
  const get = api().get;
  api().get = (async (...args: Parameters<Api["get"]>) => {
    const answer = await get(...args);
    if (args[0] !== "/knowledge/items" || !when()) return answer;
    return {
      ...answer,
      data: [...(answer.data as KnowledgeItemView[]), ...extra()],
    };
  }) as Api["get"];
};
const fixtureRule = (text: string): KnowledgeItemView => {
  const found = fixtures.views("multi").items.find((i) => i.text === text);
  if (!found) throw new Error(`no "${text}" in the fixture`);
  return found;
};
const TWICE = "Every bug fix ships with a test that failed before it";
/**
 * Rules files' count: the rules in files, Learnings not among them. One rule
 * is written in two files, so it is one row.
 */
const RULES_TOTAL =
  fixtures.views("multi").items.filter((i) => inType(i, "instructions"))
    .length - 1;
const placeIds = (text: string): string[] =>
  fixtures
    .views("multi")
    .items.filter((i) => i.text === text)
    .map((i) => i.id);
const list = (): HTMLElement => region("section[data-knowledge-list]");
/** The bodies of every give or move the page sent (`POST /items/relocate`). */
const relocated = (): ItemRelocateBody[] =>
  calls("post", "/knowledge/items/relocate").map(
    (c) => c.body as ItemRelocateBody,
  );
const filters = (): HTMLElement => region('nav[aria-label="Filters"]');
/** A group's head in the list, by the group's name. */
const head = (name: string): HTMLElement =>
  region(`section[data-knowledge-list] li[data-group="${name}"]`);
/** The list has loaded. No rule is open until one is clicked (decided 2026-12-06). */
const ready = (): Promise<HTMLElement> => waitFor(list);
/** A rule's button in the list, found by its words. */
const ruleButton = (text: string): HTMLElement => {
  const [button] = within(list()).getAllByText(text, { selector: "button" });
  if (!button) throw new Error(`no rule "${text}" in the list`);
  return button;
};
/** The first rule's button in the list. */
const firstRule = (): HTMLElement =>
  region(
    'section[data-knowledge-list] li[data-rule] button:not([role="checkbox"])',
  );
const inList = (text: string): boolean =>
  within(list()).queryAllByText(text, { selector: "button" }).length > 0;
const rowOf = (text: string): HTMLElement => {
  const row = ruleButton(text).closest("li");
  if (!row) throw new Error(`no row for "${text}"`);
  return row;
};
const pickBox = (text: string): HTMLElement => {
  const box = rowOf(text).querySelector<HTMLElement>('[role="checkbox"]');
  if (!box) throw new Error(`no pick box for "${text}"`);
  return box;
};
const chip = (name: RegExp): HTMLElement =>
  within(filters()).getByRole("button", { name });
/** The filters in use: each is a pressed chip that clears it. */
const activeChips = (): HTMLElement[] =>
  within(filters()).queryAllByRole("button", { pressed: true });
/** The search row's count, after the Filter button: "169 rules", "3 of 169". */
const shown = (): string =>
  region('input[aria-label="Search rules"]')
    .closest("label")
    ?.parentElement?.querySelector(":scope > span.tabular-nums")?.textContent ??
  "";
const calls = (method: string, url?: string) =>
  api().calls.filter(
    (c) => c.method === method && (url === undefined || c.url === url),
  );
/** Opens a Radix menu the way a pointer does. */
const openMenu = (trigger: HTMLElement): void => {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
};
/** Opens the one Filter menu. */
const openFilter = (): Promise<HTMLElement> => {
  openMenu(within(filters()).getByRole("button", { name: "Filter" }));
  return screen.findByRole("menu");
};
/** Turns one item of the Filter menu on or off. */
const pickFilter = async (name: RegExp): Promise<void> => {
  const menu = await openFilter();
  fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name }));
};
/** The last success toast's Undo, as the person would click it. */
const clickToastUndo = async (): Promise<void> => {
  const last = hoisted.toast.success.mock.calls.at(-1) as
    | [string, { action?: { onClick: () => void } }]
    | undefined;
  const action = last?.[1].action;
  if (!action) throw new Error("the last toast has no Undo");
  await act(async () => action.onClick());
};

describe("What your agents know: the list", () => {
  it("has one row of filters, the list by where it applies, and the rule's panel once a row is clicked", async () => {
    open();
    await ready();
    // From names where a rule is written, while no pane is open.
    expect(within(rowOf(PNPM)).getByText("CLAUDE.md")).toBeInTheDocument();
    fireEvent.click(ruleButton(VITEST));
    // With the pane open the pane says where it is written: the list keeps
    // the words, who has it and one date, so a rule is not cut to "The ...".
    expect(within(rowOf(PNPM)).queryByText("CLAUDE.md")).toBeNull();
    // Rules files opens by default: the rules files only, never Learnings.
    expect(inList(SNAPSHOT)).toBe(false);
    expect(shown()).toBe(`${RULES_TOTAL} rules`);
    // No filter in use, so no chip: the lenses wait in one Filter menu.
    expect(activeChips()).toHaveLength(0);
    // The type is the toolbar's tabs now, not a menu here.
    expect(within(filters()).queryByRole("button", { name: /^Type/ })).toBe(
      null,
    );
    // No second column of filters beside the app's sidebar.
    expect(document.querySelector('nav[aria-label="Views"]')).toBeNull();
    expect(head("shop-web")).toBeInTheDocument();
    expect(within(panel()).getByText("Who gets it")).toBeInTheDocument();
    expect(
      within(rowOf(VITEST)).getByText("disagrees with Copilot"),
    ).toBeInTheDocument();
    const menu = await openFilter();
    expect(
      within(menu).getByRole("menuitemcheckbox", {
        name: /^Has a problem \d+$/,
      }),
    ).toBeInTheDocument();
    for (const label of [
      "Read by",
      "Missing for",
      "Project",
      "Order by when it last changed",
    ]) {
      expect(within(menu).getByText(label)).toBeInTheDocument();
    }
  });

  it("a lens per agent: Missing for Codex shows the shared rules Codex does not read", async () => {
    open();
    await ready();
    // One "Missing for" menu, not a chip per agent.
    expect(
      within(filters()).queryAllByRole("button", {
        name: /^Missing for Codex/,
      }),
    ).toHaveLength(0);
    const item = within(await openFilter()).getByRole("menuitemcheckbox", {
      name: /^Missing for Codex\s*\d+$/,
    });
    const count = Number(item.textContent?.match(/\d+$/)?.[0]);
    expect(count).toBeGreaterThan(0);
    fireEvent.click(item);
    const codex = chip(/^Missing for Codex \d+$/);
    expect(codex).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByText(count === 1 ? "1 rule" : `${count} rules`),
    ).toBeInTheDocument();
    expect(inList(SNAPSHOT)).toBe(false);
    expect(inList(PNPM)).toBe(true);
    // No "Only some" lens any more, and none at 0.
    expect(
      within(filters()).queryByRole("button", { name: /^Only some/ }),
    ).toBeNull();
    for (const lens of within(await openFilter()).getAllByRole(
      "menuitemcheckbox",
      { name: /^Missing for/ },
    )) {
      expect(lens.textContent).not.toMatch(/ 0$/);
    }
  });

  // Fresh-eyes F5: the fix sits where the gap is seen, and picking is
  // visible without hovering.
  it("Missing for Codex offers Give Codex all N, which gives every row listed", async () => {
    fakeBridge();
    open("/knowledge?missing=codex");
    await ready();
    const give = await screen.findByRole("button", {
      name: /^Give Codex all \d+$/,
    });
    const n = Number(give.textContent?.match(/\d+$/)?.[0]);
    expect(n).toBeGreaterThan(0);
    fireEvent.click(give);
    await waitFor(() => expect(relocated()).toHaveLength(1));
    expect(relocated()[0]).toMatchObject({
      to: { kind: "agent", agent: "codex" },
    });
    // One id per row at least: a row written in two places sends both.
    expect(relocated()[0]?.ids.length ?? 0).toBeGreaterThanOrEqual(n);
  });

  it("shows every pick box without hovering, and no Give-all outside Missing for", async () => {
    open();
    await ready();
    const boxes = within(list()).getAllByRole("checkbox");
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box.className).not.toMatch(/opacity-0/);
    expect(
      screen.queryByRole("button", { name: /^Give .* all \d+$/ }),
    ).toBeNull();
  });

  it("the same words in two files are one row, written in 2 places", async () => {
    open();
    await ready();
    const twice = "Every bug fix ships with a test that failed before it";
    expect(
      within(list()).getAllByText(twice, { selector: "button" }),
    ).toHaveLength(1);
    expect(within(rowOf(twice)).getByText("2 places")).toBeInTheDocument();
    fireEvent.click(ruleButton(twice));
    expect(
      within(panel()).getByRole("region", { name: "Written in 2 places" }),
    ).toHaveTextContent(/CLAUDE\.md in shop-web.*AGENTS\.md in shop-web/);
    expect(
      within(panel()).getByRole("button", { name: "Remove from 2 places" }),
    ).toBeInTheDocument();
  });

  it("an agent from the Filter menu narrows the list, and its chip names it", async () => {
    open();
    await ready();
    await pickFilter(/^Copilot/);
    const copilot = chip(/^Read by Copilot \d+/);
    expect(copilot).toHaveAttribute("aria-pressed", "true");
    expect(activeChips()).toHaveLength(1);
    expect(inList(PNPM)).toBe(false);
    expect(ruleButton("Run the tests with jest: npm run test")).toBeTruthy();
    // Learnings reach Copilot too, but live on their own tab.
    expect(inList(SNAPSHOT)).toBe(false);
  });

  it("the sidebar lights Memory and the bar lights Vault; the page title says what it is", async () => {
    open();
    const sidebar = await screen.findByRole("navigation", { name: "Sidebar" });
    expect(
      await within(sidebar).findByRole("link", { name: /^Memory/ }),
    ).toHaveAttribute("aria-current", "page");
    const tabs = screen.getByRole("navigation", { name: "Memory pages" });
    expect(within(tabs).getByRole("link", { name: "Vault" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await ready();
    expect(meta()).toEqual([{ title: "What your agents know | Harbor" }]);
  });

  it("opens the Obsidian-style Memory Vault by default on /knowledge", async () => {
    renderAt("/knowledge", [
      {
        path: "/knowledge",
        element: (
          <>
            <AppHeaderBar />
            <KnowledgeRoute />
          </>
        ),
      },
    ]);
    await waitFor(() =>
      expect(document.querySelector("[data-memory-vault]")).not.toBeNull(),
    );
    expect(
      screen.getByRole("complementary", { name: "Vault explorer" }),
    ).toBeInTheDocument();
  });

  it("the browser tab names the page: Knowledge", () => {
    const at = (pathname: string): { title: string }[] =>
      meta({ location: { pathname } });
    expect(at("/knowledge")).toEqual([{ title: "Knowledge | Harbor" }]);
    expect(at("/knowledge/")).toEqual([{ title: "Knowledge | Harbor" }]);
  });

  it("Notes has no New rule: notes are what agents save themselves", async () => {
    open("/knowledge?type=notes");
    await ready();
    expect(screen.queryByRole("button", { name: "New rule" })).toBeNull();
    fireEvent.keyDown(document.body, { key: "n" });
    expect(
      screen.queryByRole("complementary", { name: "New rule" }),
    ).toBeNull();
  });

  it("the sidebar's agent link lands on the same filter", async () => {
    open("/knowledge?agent=copilot");
    const sidebar = await screen.findByRole("navigation", { name: "Sidebar" });
    // To fix carries the open count.
    const needs = await within(sidebar).findByRole("link", {
      name: /To fix/,
    });
    await waitFor(() => expect(needs).toHaveTextContent("8"));
    await ready();
    expect(chip(/^Read by Copilot \d+/)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("search filters as you type, and offers the words as a new rule when nothing matches", async () => {
    open();
    await ready();
    const box = region('input[aria-label="Search rules"]');
    fireEvent.change(box, { target: { value: "pnpm test" } });
    expect(ruleButton(VITEST)).toBeInTheDocument();
    expect(inList("Mock the API with msw, never by stubbing fetch")).toBe(
      false,
    );
    fireEvent.change(box, { target: { value: "Deploy on Fridays" } });
    expect(
      screen.getByText(/No rule mentions “Deploy on Fridays”/),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByText("Add it as a rule", { selector: "button" }),
    );
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    expect(
      within(sheet).getByLabelText("What should your agents know?"),
    ).toHaveValue("Deploy on Fridays");
  });

  it("/ goes to the search box, and Escape empties it", async () => {
    open();
    await ready();
    fireEvent.keyDown(document.body, { key: "/" });
    const box = region('input[aria-label="Search rules"]');
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: "msw" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box).toHaveValue("");
  });

  it("a row says who reads it in the fewest marks, and keeps its actions in one menu", async () => {
    open();
    await ready();
    const row = rowOf(PNPM);
    // The columns: what it says, where, who gets it, when it was added. The
    // pick-all box sits in the same row, over the rows' own boxes.
    const columnHead = list().firstElementChild;
    const pickAll = screen.getByRole("checkbox", {
      name: /^Pick all \d+ shown$/,
    });
    expect(columnHead).toContainElement(pickAll);
    expect(pickAll).toHaveAttribute(
      "title",
      pickAll.getAttribute("aria-label"),
    );
    expect(
      [
        ...(columnHead?.querySelectorAll<HTMLElement>(":scope > span") ?? []),
      ].map((head) => head.textContent),
    ).toEqual(
      expect.arrayContaining(["What it says", "Where", "Who gets it", "Added"]),
    );
    // The date column's name is the button that orders the list by it.
    fireEvent.click(screen.getByRole("button", { name: "Added" }));
    expect(
      await screen.findByRole("columnheader", { name: "Added" }),
    ).toHaveAttribute("aria-sort", "descending");
    // Who gets it, in the fewest marks: two readers by their short names,
    // never a strip of every agent's logo; the hover names who misses it.
    const who = within(row).getByRole("img", {
      name: "Read by Claude Code, Cursor",
    });
    expect(who).toHaveTextContent("Claude and Cursor");
    expect(who.getAttribute("title")).toMatch(
      /^Read by Claude Code, Cursor\. Not by Codex/,
    );
    // F10: the row carries no hash id (the pane's head keeps it).
    expect(row.textContent).not.toMatch(/#[0-9a-z]{6}/i);
    fireEvent.pointerEnter(row);
    // No loose buttons on a row: its actions wait in one menu.
    expect(
      within(row).queryByRole("button", { name: "Remove from CLAUDE.md" }),
    ).toBeNull();
    expect(within(row).getByText("CLAUDE.md")).toBeInTheDocument();
    openMenu(within(row).getByRole("button", { name: `Manage: ${PNPM}` }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Edit", "Give to every agent", "Delete"]);
  });

  it("a rule every agent already reads has no Give to every agent in its menu", async () => {
    open("/knowledge?type=learnings");
    await ready();
    expect(
      within(rowOf(SNAPSHOT)).getByRole("img", {
        name: "Every agent reads it",
      }),
    ).toBeInTheDocument();
    openMenu(
      within(rowOf(SNAPSHOT)).getByRole("button", {
        name: `Manage: ${SNAPSHOT}`,
      }),
    );
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Edit", "Delete"]);
  });

  it("the tabs over the list are All and one per agent, each with the count it gets", async () => {
    open();
    await ready();
    const tabs = screen.getByRole("navigation", { name: "Rules by agent" });
    const all = within(tabs).getByRole("button", { name: /^All\s*\d+$/ });
    expect(all).toHaveAttribute("aria-pressed", "true");
    // The old strip of agent cards is gone, with its one button.
    expect(screen.queryByText("Give every agent every rule")).toBeNull();
    expect(within(tabs).queryByText(/misses \d+/)).toBeNull();
    const codex = within(tabs).getByRole("button", { name: /^Codex\s*\d+$/ });
    const gets = Number(/\d+$/.exec(codex.textContent ?? "")?.[0]);
    fireEvent.click(codex);
    // The tab is the agent's view: the list is what Codex gets.
    await waitFor(() => expect(codex).toHaveAttribute("aria-pressed", "true"));
    expect(all).toHaveAttribute("aria-pressed", "false");
    expect(ruleTexts()).toHaveLength(gets);
    // Learnings reach Codex too, but are counted on their own tab.
    expect(inList(SNAPSHOT)).toBe(false);
    expect(inList(PNPM)).toBe(false);
  });

  it("an empty view says so in plain words, with New rule and the way back", async () => {
    open("/knowledge?repo=no-such-project");
    await ready();
    expect(
      within(list()).getByText(/is written for no-such-project yet\.$/),
    ).toBeInTheDocument();
    // The filter in use stays lit, so the empty list says why it is empty.
    expect(chip(/^no-such-project 0/)).toHaveAttribute("aria-pressed", "true");
    expect(
      within(list()).getByRole("button", { name: "New rule" }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(list()).getByRole("button", { name: "Show all rules" }),
    );
    expect(activeChips()).toHaveLength(0);
  });

  it("Learnings is this screen on what Harbor keeps, counted as learnings", async () => {
    open("/knowledge?type=learnings");
    await ready();
    const rows = within(list()).getAllByRole("button", { name: /\S/ });
    expect(rows.length).toBeGreaterThan(0);
    expect(screen.getByText(/^\d+ learnings?$/)).toBeInTheDocument();
    // Facts, how-tos and files stay one click away, on Harbor's own page.
    expect(
      screen.getByRole("link", { name: "Facts, how-tos and files" }),
    ).toHaveAttribute("href", "/library");
    // A Harbor rule reaches every agent.
    const rules = [...list().querySelectorAll<HTMLElement>("li[data-rule]")];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(
        within(rule).getByRole("img", { name: "Every agent reads it" }),
      ).toBeInTheDocument();
    }
  });

  it("an empty Learnings tab says in that tab's words what is missing", async () => {
    open("/knowledge?type=learnings&repo=no-such-project");
    await ready();
    expect(
      screen.getByText(/Nothing in Learnings is written for no-such-project/),
    ).toBeInTheDocument();
  });

  it("Learnings with none at all says where they come from: sessions, approved in Review", async () => {
    const get = api().get;
    api().get = (async (...args: Parameters<Api["get"]>) => {
      const answer = await get(...args);
      if (args[0] !== "/knowledge/items") return answer;
      return {
        ...answer,
        data: (answer.data as KnowledgeItemView[]).filter(
          (i) => i.source.kind !== "harbor",
        ),
      };
    }) as Api["get"];
    open("/knowledge?type=learnings");
    await ready();
    expect(screen.getByText("No learnings yet")).toBeInTheDocument();
    expect(
      screen.getByText(
        /^Harbor saves what your agents learn in your sessions\. New ones wait on To fix/,
      ),
    ).toBeInTheDocument();
  });

  it("the old ?type=harbor link opens Learnings, and lists only what Harbor keeps", async () => {
    open("/knowledge?type=harbor");
    await ready();
    expect(inList(SNAPSHOT)).toBe(true);
    expect(inList(DRIZZLE)).toBe(true);
    expect(inList(PNPM)).toBe(false);
    expect(inList(NOTE)).toBe(false);
  });

  it("with one agent, nothing about other agents shows", async () => {
    api().story = "solo";
    open();
    await ready();
    fireEvent.click(firstRule());
    await screen.findByText("Where it is written");
    expect(within(panel()).queryByText("Who gets it")).not.toBeInTheDocument();
    expect(within(filters()).queryByRole("button", { name: /^Agent/ })).toBe(
      null,
    );
    expect(
      within(filters()).queryByRole("button", {
        name: /^Only some agents know it/,
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Give to every agent/ }),
    ).toBeNull();
    expect(
      screen.getByText("disagrees with memories Claude saved itself"),
    ).toBeInTheDocument();
  });
});

/** The list's groups, by their names, top to bottom. */
const groupNames = (): string[] =>
  [...list().querySelectorAll<HTMLElement>("li[data-group]")].map(
    (li) => li.dataset.group ?? "",
  );
/** The id of the group a rule's row is drawn in. */
const scopeOf = (text: string): string | undefined => rowOf(text).dataset.scope;
/** Every rule's words in the list, top to bottom. */
const ruleTexts = (): string[] =>
  [
    ...list().querySelectorAll<HTMLElement>(
      // Not the pick box, and not the row's own menu button.
      'li[data-rule] button:not([role="checkbox"]):not([aria-haspopup="menu"])',
    ),
  ].map((button) => button.textContent ?? "");
// A skill shows in plain words: "release-notes" reads "Release notes".
const RELEASE = /^Release notes: write release notes from the PRs/;
const NOTE = "Search cache is keyed by query and locale";
/** Made-up rules for the virtual list: one project's worth, in order. */
const BULK = 2_000;
const bulkRules = (): KnowledgeItemView[] => {
  const base = fixtureRule(PNPM);
  return Array.from({ length: BULK }, (_, n) => ({
    ...base,
    id: `bulk-${n}`,
    text: `Bulk rule ${n}`,
    repoId: "zz-bulk",
    source: {
      ...base.source,
      path: "/Users/dev/code/zz-bulk/CLAUDE.md",
      line: n + 1,
    },
  }));
};
const DRIZZLE = "Never run drizzle-kit drop on the shared database";
const MONEY = "Money is stored in cents as integers, never floats";

describe("What your agents know: types, where it applies, and the graph", () => {
  it("groups by where things apply: Everywhere first, then each project by name, never Other", async () => {
    open();
    await ready();
    expect(groupNames()).toEqual([
      "All projects",
      "docs",
      "shop-api",
      "shop-web",
    ]);
    expect(groupNames()).not.toContain("Other");
    // A global file applies everywhere.
    expect(scopeOf("Never use the any type")).toBe("everywhere");
    expect(scopeOf(PLAIN)).toBe("docs");
    // Who reads a rule is on its row; the head carries no agent logos.
    expect(
      within(head("All projects")).queryByRole("img", { name: /^Read by/ }),
    ).not.toBeInTheDocument();
    expect(within(head("docs")).getByRole("heading")).toHaveTextContent(
      /^docs2/,
    );
  });

  it("Rules files, the default tab, lists only the rules files: no learnings, notes or skills", async () => {
    open();
    await ready();
    expect(inList(PNPM)).toBe(true);
    expect(inList(DRIZZLE)).toBe(false);
    expect(inList(NOTE)).toBe(false);
    expect(ruleTexts().some((t) => RELEASE.test(t))).toBe(false);
  });

  it("Learnings lists only what Harbor keeps, Everywhere first, with no badge saying what each is", async () => {
    open("/knowledge?type=learnings");
    await ready();
    expect(inList(DRIZZLE)).toBe(true);
    expect(inList(PNPM)).toBe(false);
    expect(scopeOf(DRIZZLE)).toBe("everywhere");
    // One tab, so no row needs a badge saying what it is.
    expect(within(rowOf(DRIZZLE)).queryByText("Learning")).toBeNull();
    // A learning lives in Harbor, so its pane removes it from Harbor.
    fireEvent.click(ruleButton(SNAPSHOT));
    expect(
      within(panel()).getByRole("button", { name: "Remove from Harbor" }),
    ).toBeInTheDocument();
  });

  it("the Notes tab lists only the notes agents wrote themselves, each with its kind", async () => {
    open("/knowledge?type=notes");
    await ready();
    const notes = fixtures
      .views("multi")
      .items.filter((i) => i.source.kind.endsWith("-memory"));
    expect(ruleTexts().sort()).toEqual(notes.map((i) => i.text).sort());
    expect(screen.getByText(`${notes.length} memories`)).toBeInTheDocument();
    // A memory with no kind of its own says only that it is a memory.
    expect(within(rowOf(NOTE)).getByText("Memory")).toBeInTheDocument();
    // The kind tabs add up to the whole list: no kind is "Other".
    const tabs = screen.getByRole("navigation", { name: "Kinds of note" });
    const counts = within(tabs)
      .getAllByRole("button")
      .map((tab) => Number(/\d+$/.exec(tab.textContent ?? "")?.[0]));
    expect(counts[0]).toBe(notes.length);
    expect(counts.slice(1).reduce((a, b) => a + b, 0)).toBe(notes.length);
    expect(groupNames()).toEqual(["shop-api", "shop-web"]);
  });

  it("an old ?type=instructions link is Rules too, and the filters count inside it", async () => {
    open("/knowledge?type=instructions");
    await ready();
    expect(inList(PNPM)).toBe(true);
    expect(inList(VITEST)).toBe(true);
    expect(inList(NOTE)).toBe(false);
    expect(ruleTexts().some((t) => RELEASE.test(t))).toBe(false);
    expect(shown()).toBe(`${RULES_TOTAL} rules`);
  });

  it("the Skills tab is the skills page itself, not a second list with a link to it", async () => {
    // The fixtures list no skills: the skills page says so and offers New
    // skill (its switches are covered in skills.test.tsx).
    open("/knowledge?type=skills");
    expect(await screen.findByText("No skills yet")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /New skill/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Turn skills on or off/ }),
    ).not.toBeInTheDocument();
  });

  it("an agent filter inside a type tab says what is empty in that tab's words", async () => {
    open("/knowledge?type=notes&agent=cursor");
    await ready();
    expect(
      screen.getByText("Cursor doesn't read anything in Agent memory yet."),
    ).toBeInTheDocument();
  });

  // annoyed-user, 12-07: Notes lost its "No agent reads" filter. It is a
  // chip of its own, counted by the same test as the rows it shows.
  it("Notes offers No agent reads as a chip, and its count is the rows shown", async () => {
    open("/knowledge?type=notes&show=unread");
    const empty = await screen.findByText(
      "Every one in Agent memory is read by an agent.",
    );
    expect(empty).toBeInTheDocument();
    expect(
      within(filters()).getByRole("button", { pressed: true }),
    ).toHaveTextContent("No agent reads 0");
  });

  it("the Graph draws every rule as a dot, with its projects in the settings menu", async () => {
    open("/knowledge?view=graph");
    const graph = await waitFor(() => region('section[aria-label="Graph"]'));
    expect(document.querySelector("section[data-knowledge-list]")).toBeNull();
    // The filters and the search stay over it.
    expect(activeChips()).toHaveLength(0);
    expect(
      screen.getByRole("searchbox", { name: "Search everything" }),
    ).toBeInTheDocument();
    expect(
      within(graph).getByRole("img", { name: /^\d+ dots and \d+ lines$/ }),
    ).toBeInTheDocument();
    // The legend lists All projects and each project; a click shows one alone.
    const legend = await projectsLegend();
    for (const name of ["All projects", "shop-web", "shop-api", "docs"]) {
      expect(
        within(legend).getByRole("button", { name: new RegExp(`^${name}`) }),
      ).toBeInTheDocument();
    }
    // Nothing is open until a dot or a line is clicked.
    expect(screen.queryByRole("complementary", { name: /and/ })).toBeNull();
  });

  it("the legend shows one project alone, in the address, and back", async () => {
    open("/knowledge?view=graph");
    const legend = await projectsLegend();
    const dots = (): string =>
      screen
        .getByRole("img", { name: /dots and/ })
        .getAttribute("aria-label") ?? "";
    const all = dots();
    fireEvent.click(within(legend).getByRole("button", { name: /^shop-api/ }));
    await waitFor(() =>
      expect(
        within(legend).getByRole("button", {
          name: /^shop-api/,
          pressed: true,
        }),
      ).toBeInTheDocument(),
    );
    expect(dots()).not.toBe(all);
    fireEvent.click(
      within(legend).getByRole("button", { name: "Show every project" }),
    );
    await waitFor(() => expect(dots()).toBe(all));
  });

  it("a line in a band's pane opens that rule's own pane", async () => {
    open("/knowledge?view=graph&pair=shop-api~shop-web");
    const pane = await screen.findByRole("complementary", {
      name: "shop-api and shop-web",
    });
    // It leads with the answer; the rules sit folded under it.
    expect(
      within(pane).getByText(/^shop-api and shop-web share \d+ rules?/),
    ).toBeInTheDocument();
    fireEvent.click(
      within(pane).getByRole("button", { name: /^Show the \d+ rules?$/ }),
    );
    fireEvent.click(await within(pane).findByRole("button", { name: MONEY }));
    await waitFor(() =>
      expect(within(panel()).getAllByText(MONEY).length).toBeGreaterThan(0),
    );
  });

  it("when Cursor would miss an import, Keep both leads and the import line waits under Advanced, to copy", async () => {
    open("/knowledge?view=graph&pair=shop-api~shop-web");
    const pane = await screen.findByRole("complementary", {
      name: "shop-api and shop-web",
    });
    // Cursor reads shop-web's CLAUDE.md but not its imports: said, in amber.
    expect(
      within(pane)
        .getByText(/misses imports/)
        .closest("p"),
    ).toHaveClass("text-status-warning");
    expect(
      within(pane).getByRole("button", { name: "Keep both" }),
    ).toBeEnabled();
    // No button writes an import that would lose rules.
    expect(
      within(pane).queryByRole("button", {
        name: "Make shop-web read shop-api\u2019s file",
      }),
    ).toBeNull();
    fireEvent.click(within(pane).getByRole("button", { name: "Advanced" }));
    expect(
      await within(pane).findByText("@~/code/shop-api/CLAUDE.md"),
    ).toBeInTheDocument();
    expect(
      within(pane).getByRole("button", { name: "Copy the line" }),
    ).toBeInTheDocument();
  });

  it("a safe import is the main action: Make shop-web read shop-api's file, through the Harbor app, with Undo", async () => {
    // Only Claude Code reads shop-web's CLAUDE.md, and it follows imports.
    const get = api().get;
    api().get = (async (...args: Parameters<Api["get"]>) => {
      const answer = await get(...args);
      if (args[0] !== "/knowledge/items") return answer;
      return {
        ...answer,
        data: (answer.data as KnowledgeItemView[]).map((i) =>
          i.source.path === `${SHOP_WEB}/CLAUDE.md`
            ? { ...i, loadedBy: ["claude"] }
            : i,
        ),
      };
    }) as Api["get"];
    const bridge = fakeBridge();
    open("/knowledge?view=graph&pair=shop-api~shop-web");
    const pane = await screen.findByRole("complementary", {
      name: "shop-api and shop-web",
    });
    expect(within(pane).queryByText(/misses imports/)).toBeNull();
    expect(
      within(pane).getByText(/drops its 1 shared line and reads/),
    ).toBeInTheDocument();
    fireEvent.click(
      within(pane).getByRole("button", {
        name: "Make shop-web read shop-api’s file",
      }),
    );
    await waitFor(() =>
      expect(calls("post", "/knowledge/items")[0]?.body).toEqual({
        text: "@~/code/shop-api/CLAUDE.md",
        target: { kind: "file", path: `${SHOP_WEB}/CLAUDE.md` },
      }),
    );
    const money = fixtures
      .views("multi")
      .items.find((i) => i.text.startsWith("Money") && i.repoId === "shop-web");
    expect(calls("delete")[0]?.url).toBe(`/knowledge/items/${money?.id}`);
    // The Harbor app shows each diff and writes it; the toast offers Undo.
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "shop-web reads shop-api's CLAUDE.md now",
        expect.objectContaining({ action: expect.anything() }),
      ),
    );
    await clickToastUndo();
    await waitFor(() =>
      expect(
        api().calls.filter(
          (c) => c.method === "post" && /\/history\/.+\/undo$/.test(c.url),
        ).length,
      ).toBeGreaterThan(0),
    );
  });

  it("Keep both closes the pane and writes nothing", async () => {
    open("/knowledge?view=graph&pair=shop-api~shop-web");
    const pane = await screen.findByRole("complementary", {
      name: "shop-api and shop-web",
    });
    fireEvent.click(within(pane).getByRole("button", { name: "Keep both" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "shop-api and shop-web" }),
      ).toBeNull(),
    );
    expect(api().calls.filter((c) => c.method !== "get")).toHaveLength(0);
  });

  it("an old ?project= link opens with that project shown alone", async () => {
    open("/knowledge?view=graph&project=shop-api");
    const legend = await projectsLegend();
    expect(
      within(legend).getByRole("button", { name: /^shop-api/, pressed: true }),
    ).toBeInTheDocument();
  });

  it("the Graph keeps an agent filter: Codex reads neither shop's copy, so their shared rules do not open", async () => {
    open("/knowledge?view=graph&agent=codex&pair=shop-api~shop-web");
    await waitFor(() => region('section[aria-label="Graph"]'));
    expect(activeChips()).toHaveLength(1);
    expect(
      screen.queryByRole("complementary", { name: "shop-api and shop-web" }),
    ).toBeNull();
  });

  it("notes show by default, and the settings turn them off", async () => {
    open("/knowledge?view=graph&type=notes");
    const graph = await waitFor(() => region('section[aria-label="Graph"]'));
    await waitFor(() =>
      expect(
        within(graph).getByRole("img", { name: /^\d+ dots and/ }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(
      within(graph).getByRole("button", { name: "Graph settings" }),
    );
    fireEvent.click(
      await screen.findByRole("switch", { name: "Agent memory" }),
    );
    await waitFor(() =>
      expect(
        within(graph).getByText("Nothing to show with these settings."),
      ).toBeInTheDocument(),
    );
  });

  it("the screen's search stays over the Graph, and Enter opens the best match in the rule pane", async () => {
    open("/knowledge?view=graph");
    await waitFor(() => region('section[aria-label="Graph"]'));
    const field = screen.getByRole("searchbox", {
      name: "Search everything",
    });
    fireEvent.change(field, { target: { value: "drizzle-kit drop" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() =>
      expect(within(panel()).getAllByText(DRIZZLE).length).toBeGreaterThan(0),
    );
    expect(
      document.querySelector('section[aria-label="Graph"]'),
    ).not.toBeNull();
  });

  it("draws only the rows in view: 2,000 rules put fewer than 100 rows in the page", async () => {
    setTestViewportHeight(720);
    withMoreRules(bulkRules);
    open();
    await ready();
    const rows = list().querySelectorAll("li[data-rule]");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    // The count still says all of them.
    const total = RULES_TOTAL + BULK;
    expect(
      screen.getByText(`${total.toLocaleString()} rules`),
    ).toBeInTheDocument();
    expect(inList("Bulk rule 1500")).toBe(false);
  });

  it("a ?item= link to rule 1,500 of 2,000 draws it, opens it and scrolls to it", async () => {
    setTestViewportHeight(720);
    withMoreRules(bulkRules);
    open("/knowledge?item=bulk-1500");
    await ready();
    await waitFor(() => expect(inList("Bulk rule 1500")).toBe(true));
    expect(rowOf("Bulk rule 1500")).toHaveAttribute("data-rule", "bulk-1500");
    expect(
      within(rowOf("Bulk rule 1500")).getByText("Bulk rule 1500", {
        selector: "button",
      }),
    ).toHaveAttribute("aria-current", "true");
    expect(
      within(panel()).getAllByText("Bulk rule 1500").length,
    ).toBeGreaterThan(0);
    // The list scrolled down to it, so the rows around it are drawn too.
    const viewport = region(
      "section[data-knowledge-list] [data-radix-scroll-area-viewport]",
    );
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(36 * 1000));
    await waitFor(() => expect(inList("Bulk rule 1501")).toBe(true));
    expect(list().querySelectorAll("li[data-rule]").length).toBeLessThan(100);
  });

  it("J past the bottom of the view scrolls the next rule into it", async () => {
    setTestViewportHeight(360);
    withMoreRules(bulkRules);
    open("/knowledge?item=bulk-40");
    await ready();
    await waitFor(() => expect(inList("Bulk rule 40")).toBe(true));
    const viewport = region(
      "section[data-knowledge-list] [data-radix-scroll-area-viewport]",
    );
    const before = viewport.scrollTop;
    for (let n = 0; n < 30; n += 1) {
      fireEvent.keyDown(document.body, { key: "j" });
    }
    await waitFor(() => expect(inList("Bulk rule 70")).toBe(true));
    expect(rowOf("Bulk rule 70")).toHaveAttribute("data-rule", "bulk-70");
    expect(viewport.scrollTop).toBeGreaterThan(before);
  });

  it("/map still works: it lands on the Graph view with its project shown alone", async () => {
    renderAt("/map?repo=docs", [
      { path: "/map", element: <MapRoute /> },
      { path: "/knowledge", element: <KnowledgeRoute /> },
    ]);
    const legend = await projectsLegend();
    expect(
      within(legend).getByRole("button", { name: /^docs/, pressed: true }),
    ).toBeInTheDocument();
  });
});

describe("What your agents know: the panel", () => {
  it("nothing is open on arrival; a click opens the rule, Esc and ✕ close it", async () => {
    open();
    await ready();
    expect(document.querySelector("aside")).toBeNull();
    fireEvent.click(ruleButton(VITEST));
    expect(within(panel()).getByDisplayValue(VITEST)).toBeInTheDocument();
    expect(ruleButton(VITEST)).toHaveAttribute("aria-current", "true");
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("aside")).toBeNull());
    expect(ruleButton(VITEST)).not.toHaveAttribute("aria-current");
    fireEvent.click(ruleButton(PNPM));
    fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(document.querySelector("aside")).toBeNull());
  });

  it("picking a rule opens it; where it is written shows plainly, and J moves on", async () => {
    open();
    await ready();
    fireEvent.click(ruleButton(VITEST));
    expect(
      within(panel()).getByText("CLAUDE.md in shop-web, line 12"),
    ).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "j" });
    expect(
      within(panel()).getByDisplayValue(
        "Every bug fix ships with a test that failed before it",
      ),
    ).toBeInTheDocument();
  });

  it("a rule agents ignore leads with what they ran, and Ask first makes a guardrail through the Guardrails page's calls, with Undo", async () => {
    const pnpm = fixtureRule(PNPM);
    const command = fixtures
      .findings("multi")
      .filter((f) => f.kind === "broken")
      .flatMap((f) => f.options.flatMap((o) => o.changes))
      .find((c) => c.type === "guardrail");
    if (command?.type !== "guardrail") throw new Error("no guardrail change");
    const made = { id: "g1", mode: "OBSERVE" };
    const real = { ...api() };
    api().post = (async (url: string, body: unknown) => {
      if (!url.endsWith("/context/guardrails")) return real.post(url, body);
      api().calls.push({ method: "post", url, body });
      return { data: { success: true, data: made } };
    }) as Api["post"];
    api().patch = (async (url: string, body: unknown) => {
      if (!url.endsWith("/g1/mode")) return real.patch(url, body);
      api().calls.push({ method: "patch", url, body });
      return { data: { success: true, data: { ...made, mode: "HOLD" } } };
    }) as Api["patch"];
    api().delete = (async (url: string) => {
      if (!url.endsWith("/context/guardrails/g1")) return real.delete(url);
      api().calls.push({ method: "delete", url });
      return { data: {} };
    }) as Api["delete"];
    open(`/knowledge?item=${pnpm.id}`);
    await ready();
    const lead = within(panel()).getByRole("region", {
      name: "Agents ignore this rule",
    });
    expect(lead).toHaveTextContent(
      `Agents ran ${command.pattern} ${pnpm.brokenCount === 1 ? "once" : `${pnpm.brokenCount} times`} in 30 days though this rule says not to.`,
    );
    // The same thing from the terminal, following the chosen mode.
    expect(lead).toHaveTextContent(/harbor guardrails add .+ block/);
    fireEvent.mouseDown(within(lead).getByRole("tab", { name: "Ask first" }));
    expect(lead).toHaveTextContent(/harbor guardrails add .+ hold/);
    fireEvent.click(within(lead).getByRole("button", { name: "Ask first" }));
    await waitFor(() =>
      expect(
        calls("post").find((c) => c.url.endsWith("/context/guardrails"))?.body,
      ).toEqual({
        command: command.pattern,
        title: expect.any(String),
        origin: "AUTHORED",
      }),
    );
    await waitFor(() =>
      expect(
        calls("patch").find((c) => c.url.endsWith("/g1/mode"))?.body,
      ).toEqual({ mode: "HOLD" }),
    );
    expect(await within(lead).findByText(/Asking first before/)).toBeVisible();
    await clickToastUndo();
    await waitFor(() =>
      expect(
        calls("delete").some((c) => c.url.endsWith("/context/guardrails/g1")),
      ).toBe(true),
    );
  });

  it("list rows carry To fix's problem badge and what each rule costs", async () => {
    open();
    await ready();
    const pnpm = fixtureRule(PNPM);
    const badge = within(rowOf(PNPM)).getByText(
      `Ignored ${pnpm.brokenCount === 1 ? "once" : `${pnpm.brokenCount} times`}`,
    );
    // A problem is an amber badge, never grey words in an outline.
    expect(badge).toHaveClass("bg-status-warning/15", "text-status-warning");
    const words = PNPM.trim().split(/\s+/).length;
    expect(within(rowOf(PNPM)).getByText(`${words} words`)).toBeInTheDocument();
  });

  it("the footer names what each action does", async () => {
    open(`/knowledge?item=${itemId(PNPM)}`);
    await ready();
    // Agents ignore it: the pane leads with Block it, not a trip to To fix.
    expect(
      within(panel()).getByRole("button", { name: "Block it" }),
    ).toBeInTheDocument();
    expect(
      within(panel()).getByRole("button", { name: "Remove from CLAUDE.md" }),
    ).toBeInTheDocument();
    fireEvent.click(ruleButton(VITEST));
    expect(
      within(panel()).getByRole("button", { name: "Fix the disagreement" }),
    ).toBeInTheDocument();
  });

  it("the words are a box to type in; Save changes shows once they differ, and a Harbor rule is saved by the server alone", async () => {
    const id = itemId(SNAPSHOT);
    open(`/knowledge?item=${id}`);
    await ready();
    // No Edit step: the box is there, and nothing to save until it changes.
    expect(within(panel()).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(
      within(panel()).queryByRole("button", { name: "Save changes" }),
    ).toBeNull();
    const box = within(panel()).getByLabelText(/words/);
    expect(box).toHaveValue(SNAPSHOT);
    fireEvent.change(box, {
      target: { value: "Snapshot tests are never allowed" },
    });
    // Cancel puts the saved words back, and the footer is as it was.
    fireEvent.click(within(panel()).getByRole("button", { name: "Cancel" }));
    expect(box).toHaveValue(SNAPSHOT);
    expect(
      within(panel()).queryByRole("button", { name: "Save changes" }),
    ).toBeNull();
    fireEvent.change(box, {
      target: { value: "Snapshot tests are never allowed" },
    });
    fireEvent.click(
      within(panel()).getByRole("button", { name: "Save changes" }),
    );
    await waitFor(() =>
      expect(calls("patch")).toEqual([
        expect.objectContaining({
          url: `/knowledge/items/${id}`,
          body: { text: "Snapshot tests are never allowed" },
        }),
      ]),
    );
    expect(api().calls.some((c) => c.url.includes("/edits/"))).toBe(false);
  });

  it("E opens the words; a rule in a file is saved through the Harbor app", async () => {
    const bridge = fakeBridge();
    open(`/knowledge?item=${itemId(VITEST)}`);
    await ready();
    fireEvent.keyDown(document.body, { key: "e" });
    const box = within(panel()).getByLabelText(/words/);
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: `${VITEST} --run` } });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/edits/e1/applied")).toHaveLength(
        1,
      ),
    );
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      expect.objectContaining({ type: "file-edit", after: `${VITEST} --run` }),
    ]);
  });

  it("Who gets it: Give to Codex copies it into AGENTS.md, and after it the panel and the count agree", async () => {
    const bridge = fakeBridge();
    // After the write, the server's list has the copy in AGENTS.md.
    const get = api().get;
    let copied = false;
    api().get = (async (...args: Parameters<Api["get"]>) => {
      const answer = await get(...args);
      if (!copied || args[0] !== "/knowledge/items") return answer;
      const list = answer.data as KnowledgeItemView[];
      const vitest = list.find((i) => i.text === VITEST);
      if (!vitest) return answer;
      const copy: KnowledgeItemView = {
        ...vitest,
        id: "copy-in-agents-md",
        source: {
          ...vitest.source,
          kind: "agents-md",
          path: `${SHOP_WEB}/AGENTS.md`,
        },
        loadedBy: ["codex"],
      };
      return { ...answer, data: [...list, copy] };
    }) as Api["get"];
    open(`/knowledge?item=${itemId(VITEST)}`);
    await ready();
    const total = shown();
    const who = within(panel()).getByRole("region", { name: "Who gets it" });
    expect(who).toHaveTextContent("Claude CodeGets it");
    // The agent that misses it shows only its Give.
    expect(who).toHaveTextContent("CodexGive");
    expect(who).not.toHaveTextContent("Doesn't get it");
    // The same Give from the terminal, by the id the pane's head shows.
    expect(
      within(who).getByRole("button", {
        name: `Copy harbor instructions give ${itemId(VITEST).slice(-6)} to codex`,
      }),
    ).toBeTruthy();
    const copy = within(who).getByRole("button", { name: "Give to Codex" });
    // The row names the agent, so its button is one word and fits the pane:
    // "Give to Copilot" ran past the pane's edge at 360px.
    expect(copy).toHaveTextContent(/^Give$/);
    // Status is its own nowrap cell, never folded onto two lines.
    expect(within(who).getAllByText("Gets it")[0]).toHaveClass(
      "whitespace-nowrap",
    );
    // The server decides on the list before the copy, then reads it after.
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      const answer = await post(url, body);
      if (url === "/knowledge/items/relocate") copied = true;
      return answer;
    };
    fireEvent.click(copy);
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/edits/e2/applied")).toHaveLength(
        1,
      ),
    );
    // The server picks the file Codex reads; the page only names the agent.
    expect(relocated()).toEqual([
      { ids: [itemId(VITEST)], to: { kind: "agent", agent: "codex" } },
    ]);
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
    // The toast names the file the rule went into.
    expect(hoisted.toast.success).toHaveBeenCalledWith(
      "Added to AGENTS.md",
      expect.objectContaining({
        position: "bottom-right",
        description: "Codex reads it now. CLAUDE.md keeps it too.",
      }),
    );
    // The screen agrees with its toast: still one row, now written in 2
    // places, and Codex reads it.
    await waitFor(() =>
      expect(
        within(panel()).getByRole("region", { name: "Written in 2 places" }),
      ).toBeInTheDocument(),
    );
    expect(
      within(panel()).getByRole("region", { name: "Who gets it" }),
    ).toHaveTextContent("CodexGets it");
    expect(shown()).toBe(total);
  });

  it("Give it, with no file that agent reads in the project, makes that file: never a Harbor copy", async () => {
    fakeBridge();
    const id = itemId(PLAIN);
    open(`/knowledge?item=${id}`);
    await ready();
    const who = within(panel()).getByRole("region", { name: "Who gets it" });
    const give = within(who).getByRole("button", { name: "Give to Codex" });
    fireEvent.click(give);
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Added to AGENTS.md",
        expect.objectContaining({
          description: expect.stringMatching(
            /^Codex reads it now\. .+ keeps it too\.$/,
          ),
        }),
      ),
    );
    expect(relocated()).toEqual([
      { ids: [id], to: { kind: "agent", agent: "codex" } },
    ]);
  });

  it("Give to every agent keeps it in its file and writes the files the others read", async () => {
    const bridge = fakeBridge();
    const id = itemId("Mock the API with msw, never by stubbing fetch");
    open(`/knowledge?item=${id}`);
    await ready();
    const who = within(panel()).getByRole("region", { name: "Who gets it" });
    fireEvent.click(
      within(who).getByRole("button", { name: "Give to every agent" }),
    );
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        expect.stringMatching(/^Added to .*AGENTS\.md/),
        expect.objectContaining({
          description: expect.stringMatching(
            /^Every agent reads it now\. .+ keeps it too\.$/,
          ),
        }),
      ),
    );
    expect(relocated()).toEqual([{ ids: [id], to: { kind: "every-agent" } }]);
    // The app writes the files; Harbor keeps no copy of its own.
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
    expect(calls("post", "/knowledge/items/edits/e2/applied")).toHaveLength(1);
  });

  it("Move to another rules file sends a file target", async () => {
    fakeBridge();
    const id = itemId(VITEST);
    open(`/knowledge?item=${id}`);
    await ready();
    // Where it is written (From) is the control that moves it.
    openMenu(within(panel()).getByRole("button", { name: /^Move from / }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /^AGENTS\.md in shop-web/ }),
    );
    await waitFor(() => expect(relocated()).toHaveLength(1));
    expect(relocated()).toEqual([
      { ids: [id], to: { kind: "file", path: `${SHOP_WEB}/AGENTS.md` } },
    ]);
  });

  it("a Harbor rule opens in Harbor's rules; a rule in a file opens the file", async () => {
    open("/knowledge?item=31771910fa16d8d52f153f7acfca69e575294fb0");
    await ready();
    expect(
      within(panel()).getByRole("link", { name: "Open in Harbor's rules" }),
    ).toHaveAttribute("href", "/library?edit=conv_api_port");
    const bridge = fakeBridge();
    fireEvent.click(ruleButton(VITEST));
    fireEvent.click(
      within(panel()).getByRole("button", { name: /Open the file/ }),
    );
    expect(bridge.openPath).toHaveBeenCalledWith(`${SHOP_WEB}/CLAUDE.md`);
  });

  it("lists the changes Harbor made to the rule, with Undo", async () => {
    open(`/knowledge?item=${itemId(PLAIN)}`);
    await ready();
    const changes = await within(panel()).findByRole("region", {
      name: "Changes Harbor made",
    });
    // Folded until asked for.
    fireEvent.click(
      within(changes).getByRole("button", { name: /^Changes Harbor made/ }),
    );
    expect(
      await within(changes).findByText(
        "Removed a duplicate line from docs/CLAUDE.md",
      ),
    ).toBeInTheDocument();
    expect(
      within(changes).getByRole("button", { name: "Undo" }),
    ).toBeInTheDocument();
  });
});

describe("What your agents know: writes", () => {
  it("removes a Harbor rule from its panel, the next rule takes the panel, and Undo rereads the rules", async () => {
    const id = itemId(SNAPSHOT);
    open(`/knowledge?type=learnings&item=${id}`);
    await ready();
    // The row has no buttons; Remove is in the open rule's panel.
    expect(
      within(rowOf(SNAPSHOT)).queryByRole("button", {
        name: "Remove from Harbor",
      }),
    ).toBeNull();
    fireEvent.click(
      within(panel()).getByRole("button", { name: /^Remove from Harbor/ }),
    );
    await confirmRemove("Remove from Harbor");
    await waitFor(() =>
      expect(calls("delete", `/knowledge/items/${id}`)).toHaveLength(1),
    );
    await waitFor(() =>
      expect(within(panel()).queryByDisplayValue(SNAPSHOT)).toBeNull(),
    );
    expect(hoisted.toast.success).toHaveBeenCalledWith(
      "Removed from Harbor",
      expect.objectContaining({ position: "bottom-right" }),
    );
    const reads = calls("get", "/knowledge/items").length;
    await clickToastUndo();
    await waitFor(() =>
      expect(calls("post", "/knowledge/history/h-items/undo")).toHaveLength(1),
    );
    await waitFor(() =>
      expect(calls("get", "/knowledge/items").length).toBeGreaterThan(reads),
    );
  });

  it("without the Harbor app, a change to a file is off and says why, and asks nothing of the server", async () => {
    open(`/knowledge?item=${itemId(VITEST)}`);
    await ready();
    // The app's one banner says it; the buttons stay where they are, off.
    const remove = within(panel()).getByRole("button", {
      name: "Remove from CLAUDE.md",
    });
    expect(remove).toBeDisabled();
    fireEvent.click(remove);
    expect(calls("delete")).toHaveLength(0);
  });

  it("a file that changed since the scan: nothing is written, and Harbor reads it again", async () => {
    const bridge = fakeBridge();
    const remove = api().delete;
    api().delete = async (url: string) => {
      await remove(url);
      throw Object.assign(new Error("Request failed with status code 409"), {
        isAxiosError: true,
        response: { status: 409, data: {} },
      });
    };
    open(`/knowledge?item=${itemId(VITEST)}`);
    await ready();
    fireEvent.click(
      within(panel()).getByRole("button", { name: "Remove from CLAUDE.md" }),
    );
    await confirmRemove("Remove from CLAUDE.md");
    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        "Nothing was changed",
        expect.objectContaining({ description: FILE_CHANGED }),
      ),
    );
    expect(bridge.scanNow).toHaveBeenCalled();
    expect(bridge.applyChanges).not.toHaveBeenCalled();
  });

  it("a write turned down in the Harbor app is reported, so Harbor takes its side back", async () => {
    fakeBridge({
      applyChanges: vi.fn(async () => ({ ok: false, error: "you said no" })),
    });
    open(`/knowledge?item=${itemId(VITEST)}`);
    await ready();
    fireEvent.click(
      within(panel()).getByRole("button", { name: "Remove from CLAUDE.md" }),
    );
    await confirmRemove("Remove from CLAUDE.md");
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/edits/e2/applied")).toEqual([
        expect.objectContaining({ body: { ok: false, error: "you said no" } }),
      ]),
    );
    expect(hoisted.toast.success).not.toHaveBeenCalled();
  });

  it("shift picks a range; the bar under the list gives them all to every agent, a rule in two files once", async () => {
    const bridge = fakeBridge();
    open();
    await ready();
    fireEvent.click(pickBox("Mock the API with msw, never by stubbing fetch"));
    fireEvent.click(pickBox("E2E tests live in e2e/, run with pnpm e2e"), {
      shiftKey: true,
    });
    // The count floats in a bar over the list's foot, with room left under
    // the last row so it never hides one.
    expect(region('[role="toolbar"][aria-label="4 picked"]')).toBeTruthy();
    // One bar does it all; the panel only lists them.
    expect(
      within(pickedPanel()).queryByRole("button", { name: /every agent/ }),
    ).toBeNull();
    expect(within(pickedPanel()).queryByText(/rules picked/)).toBeNull();
    for (const name of [
      "Give to every agent",
      "Give to",
      "Move",
      "Remove",
      "Clear",
    ]) {
      expect(
        within(pickBar()).getByRole("button", { name }),
      ).toBeInTheDocument();
    }
    fireEvent.click(
      within(pickBar()).getByRole("button", { name: "Give to every agent" }),
    );
    // Every agent already reads the rule written in two files, so it is left
    // as it is; the other three go in one request. Each stays in its file
    // and goes into the files the other agents read, which the app writes.
    await waitFor(() => expect(relocated()).toHaveLength(1));
    expect(relocated()).toEqual([
      {
        ids: [
          itemId("Mock the API with msw, never by stubbing fetch"),
          itemId(VITEST),
          itemId("E2E tests live in e2e/, run with pnpm e2e"),
        ],
        to: { kind: "every-agent" },
      },
    ]);
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(document.querySelector('[role="toolbar"]')).toBeNull(),
    );
  });

  it("a rule written in two files moves to Harbor as one rule, in one write", async () => {
    const bridge = fakeBridge();
    const [first] = placeIds(TWICE);
    open(`/knowledge?item=${first}`);
    await ready();
    // Where it is written (From) is the control that moves it.
    openMenu(within(panel()).getByRole("button", { name: /^Move from / }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Harbor/ }));
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/edits/e2/applied")).toHaveLength(
        1,
      ),
    );
    // Which copy moves and which goes is the server's (relocate.ts).
    expect(relocated()).toHaveLength(1);
    expect(relocated()[0]?.ids).toEqual([first]);
    expect(relocated()[0]?.to.kind).toBe("harbor");
    expect(calls("delete")).toEqual([]);
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
  });

  it("picks from two projects are given to every agent in one write", async () => {
    fakeBridge();
    open();
    await ready();
    fireEvent.click(pickBox(VITEST));
    fireEvent.click(pickBox(PLAIN));
    fireEvent.click(
      within(pickBar()).getByRole("button", { name: "Give to every agent" }),
    );
    await waitFor(() => expect(relocated()).toHaveLength(1));
    // "every-agent": the server keeps a copy of each in its own project.
    expect(relocated()[0]?.to).toEqual({ kind: "every-agent" });
    expect([...(relocated()[0]?.ids ?? [])].sort()).toEqual(
      [itemId(VITEST), itemId(PLAIN)].sort(),
    );
  });

  it("a give the server refuses changes nothing, and says why", async () => {
    fakeBridge();
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      if (url === "/knowledge/items/relocate") {
        throw Object.assign(new Error("Request failed with status code 409"), {
          isAxiosError: true,
          response: {
            status: 409,
            data: { message: "Scan again, then try again." },
          },
        });
      }
      return post(url, body);
    };
    open();
    await ready();
    fireEvent.click(pickBox(VITEST));
    fireEvent.click(pickBox(PLAIN));
    fireEvent.click(
      within(pickBar()).getByRole("button", { name: "Give to every agent" }),
    );
    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        "Nothing was changed",
        expect.objectContaining({
          position: "bottom-right",
          description: "Scan again, then try again.",
        }),
      ),
    );
    expect(hoisted.toast.success).not.toHaveBeenCalled();
  });

  it("removes picked rules in one delete", async () => {
    fakeBridge();
    open();
    await ready();
    fireEvent.click(pickBox(VITEST));
    fireEvent.click(pickBox(PNPM));
    const trigger = within(pickBar()).getByRole("button", { name: "Remove" });
    // Calm, never red: the confirm names the consequence.
    expect(trigger.className).not.toContain("text-destructive");
    fireEvent.click(trigger);
    // Nothing is removed until the confirm.
    expect(calls("post", "/knowledge/items/bulk")).toHaveLength(0);
    expect(
      await screen.findByRole("heading", { name: "Remove 2 rules?" }),
    ).toBeInTheDocument();
    const confirm = await confirmRemove("Remove 2 rules");
    // The confirm that deletes is grey, as Linear does it; its words say so.
    expect(confirm.className.split(/\s+/)).toContain("bg-secondary");
    expect(confirm.className.split(/\s+/)).not.toContain("bg-destructive");
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/bulk")).toHaveLength(1),
    );
    expect(calls("post", "/knowledge/items/bulk")[0]?.body).toEqual({
      ids: expect.arrayContaining([itemId(VITEST), itemId(PNPM)]),
      action: "delete",
    });
  });

  it("Keep it closes the remove confirm and removes nothing", async () => {
    fakeBridge();
    open(`/knowledge?item=${itemId(VITEST)}`);
    await ready();
    fireEvent.click(
      within(panel()).getByRole("button", { name: "Remove from CLAUDE.md" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("delete")).toHaveLength(0);
    expect(calls("post", "/knowledge/items/bulk")).toHaveLength(0);
  });

  it("Escape clears the pick, and the open rule comes back", async () => {
    open();
    await ready();
    fireEvent.click(ruleButton(VITEST));
    fireEvent.click(pickBox("Mock the API with msw, never by stubbing fetch"));
    expect(region('[role="toolbar"]')).toBeTruthy();
    expect(pickedPanel()).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(document.querySelector('[role="toolbar"]')).toBeNull(),
    );
    expect(within(panel()).getByDisplayValue(VITEST)).toBeInTheDocument();
  });
});

describe("What your agents know: a rule for one folder", () => {
  const FOLDER_RULE = "The API package uses fastify";
  const nested = (): KnowledgeItemView => {
    const root = fixtureRule("Mock the API with msw, never by stubbing fetch");
    return {
      ...root,
      id: "nested-agents-md",
      text: FOLDER_RULE,
      source: {
        ...root.source,
        kind: "agents-md",
        path: `${SHOP_WEB}/packages/api/AGENTS.md`,
        line: 3,
      },
      loadedBy: ["codex"],
    };
  };

  it("giving it to every agent asks first, in plain words, and Keep changes nothing", async () => {
    fakeBridge();
    withMoreRules(() => [nested()]);
    open("/knowledge?item=nested-agents-md");
    await ready();
    const who = within(panel()).getByRole("region", { name: "Who gets it" });
    fireEvent.click(
      within(who).getByRole("button", { name: "Give to every agent" }),
    );
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent(
      "This rule was only for packages/api. Every agent will now read it for the whole project.",
    );
    fireEvent.click(
      within(ask).getByRole("button", { name: "Keep it to the folder" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // The server asked and wrote nothing; Keep sends nothing more.
    expect(relocated()).toEqual([
      { ids: ["nested-agents-md"], to: { kind: "every-agent" } },
    ]);
    expect(calls("post", "/knowledge/items/edits/e2/applied")).toEqual([]);
  });

  it("confirmed, Harbor gives it to every agent for the project", async () => {
    fakeBridge();
    withMoreRules(() => [nested()]);
    open("/knowledge?item=nested-agents-md");
    await ready();
    const who = within(panel()).getByRole("region", { name: "Who gets it" });
    fireEvent.click(
      within(who).getByRole("button", { name: "Give to every agent" }),
    );
    const ask = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(ask).getByRole("button", { name: "Give to every agent" }),
    );
    await waitFor(() =>
      expect(relocated()).toEqual([
        { ids: ["nested-agents-md"], to: { kind: "every-agent" } },
        {
          ids: ["nested-agents-md"],
          to: { kind: "every-agent" },
          widen: true,
        },
      ]),
    );
  });

  it("a rule at the project's top asks nothing", async () => {
    fakeBridge();
    const id = itemId("Mock the API with msw, never by stubbing fetch");
    open(`/knowledge?item=${id}`);
    await ready();
    const who = within(panel()).getByRole("region", { name: "Who gets it" });
    fireEvent.click(
      within(who).getByRole("button", { name: "Give to every agent" }),
    );
    await waitFor(() => expect(relocated()).toHaveLength(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("What your agents know: New rule", () => {
  it("a new rule is opened and picked out in the list once it is saved", async () => {
    const text = "Ask before adding a dependency";
    let added = false;
    withMoreRules(
      () => [
        {
          ...fixtureRule(SNAPSHOT),
          id: "new-rule",
          text,
        },
      ],
      () => added,
    );
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      if (url === "/knowledge/items") added = true;
      return post(url, body);
    };
    open("/knowledge?type=learnings");
    await ready();
    fireEvent.keyDown(document.body, { key: "n" });
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    fireEvent.change(
      within(sheet).getByLabelText("What should your agents know?"),
      { target: { value: text } },
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Add rule" }));
    // The add, the save and the reread take a moment on a busy run.
    await waitFor(
      () => expect(within(panel()).getByDisplayValue(text)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(ruleButton(text)).toHaveAttribute("aria-current", "true");
  });

  it("N on Learnings opens it; every agent is the default, kept in Harbor", async () => {
    open("/knowledge?type=learnings");
    await ready();
    fireEvent.keyDown(document.body, { key: "n" });
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    expect(
      within(sheet).getByRole("radio", { name: /^Every agent/ }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(sheet).getByRole("img", { name: "Every agent knows it" }),
    ).toBeInTheDocument();
    fireEvent.change(
      within(sheet).getByLabelText("What should your agents know?"),
      { target: { value: "Ask before adding a dependency" } },
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Add rule" }));
    await waitFor(() =>
      expect(calls("post", "/knowledge/items")).toEqual([
        expect.objectContaining({
          body: {
            text: "Ask before adding a dependency",
            target: { kind: "harbor", repoId: null },
          },
        }),
      ]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "New rule" }),
      ).toBeNull(),
    );
    expect(api().calls.some((c) => c.url.includes("/edits/"))).toBe(false);
  });

  it("New rule on Rules files starts on one rules file; kept in Harbor instead, it opens on Learnings", async () => {
    open();
    await ready();
    fireEvent.keyDown(document.body, { key: "n" });
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    expect(
      within(sheet).getByRole("radio", { name: /^One rules file/ }),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(sheet).getByRole("radio", { name: /^Every agent/ }));
    fireEvent.change(
      within(sheet).getByLabelText("What should your agents know?"),
      { target: { value: "Ask before adding a dependency" } },
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Add rule" }));
    // The add, the save and the reread take a moment on a busy run.
    await waitFor(
      () =>
        expect(
          within(
            screen.getByRole("navigation", { name: "Memory pages" }),
          ).getByRole("link", { name: "Vault" }),
        ).toHaveAttribute("aria-current", "page"),
      { timeout: 5000 },
    );
  });

  it("one rules file: a plain-named file list, who will know it, then the Harbor app writes it", async () => {
    const bridge = fakeBridge();
    open();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New rule" }));
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    fireEvent.change(
      within(sheet).getByLabelText("What should your agents know?"),
      { target: { value: "Ask before adding a dependency" } },
    );
    fireEvent.click(
      within(sheet).getByRole("radio", { name: /^One rules file/ }),
    );
    const file = within(sheet).getByRole("combobox", { name: "The file" });
    expect(file).toHaveTextContent("Pick a rules file");
    expect(
      within(sheet).getByText("You’ll see the change before it’s saved."),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByRole("button", { name: "Add rule" }),
    ).toBeDisabled();
    fireEvent.keyDown(file, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("option", { name: "AGENTS.md in shop-web" }),
    );
    expect(
      within(sheet).getByRole("img", {
        name: "Known by Codex, Cursor, Copilot",
      }),
    ).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole("button", { name: "Add rule" }));
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/edits/e2/applied")).toHaveLength(
        1,
      ),
    );
    expect(calls("post", "/knowledge/items")[0]?.body).toEqual({
      text: "Ask before adding a dependency",
      target: { kind: "file", path: `${SHOP_WEB}/AGENTS.md` },
    });
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
  });

  it("a file picked, then Every agent again: it still goes to Harbor for every project", async () => {
    fakeBridge();
    open();
    await ready();
    fireEvent.keyDown(document.body, { key: "n" });
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    fireEvent.change(
      within(sheet).getByLabelText("What should your agents know?"),
      { target: { value: "Keep pull requests small" } },
    );
    fireEvent.click(
      within(sheet).getByRole("radio", { name: /^One rules file/ }),
    );
    fireEvent.keyDown(
      within(sheet).getByRole("combobox", { name: "The file" }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "AGENTS.md in shop-web" }),
    );
    fireEvent.click(within(sheet).getByRole("radio", { name: /^Every agent/ }));
    expect(
      within(sheet).getByRole("combobox", { name: "For" }),
    ).toHaveTextContent("Every project");
    fireEvent.click(within(sheet).getByRole("button", { name: "Add rule" }));
    await waitFor(() =>
      expect(calls("post", "/knowledge/items")[0]?.body).toEqual({
        text: "Keep pull requests small",
        target: { kind: "harbor", repoId: null },
      }),
    );
  });

  it("one rules file without the Harbor app asks nothing of the server", async () => {
    open();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New rule" }));
    const sheet = await screen.findByRole("complementary", {
      name: "New rule",
    });
    fireEvent.click(
      within(sheet).getByRole("radio", { name: /^One rules file/ }),
    );
    // The button keeps its words, off, with the reason on hover.
    expect(
      within(sheet).getByRole("button", { name: "Add rule" }),
    ).toBeDisabled();
    expect(calls("post", "/knowledge/items")).toHaveLength(0);
  });
});

it("First look leaves the sidebar once it has been seen", async () => {
  useFirstLookSeen.setState({ seen: false });
  open();
  const sidebar = await screen.findByRole("navigation", { name: "Sidebar" });
  expect(
    within(sidebar).getByRole("link", { name: /First look/ }),
  ).toBeInTheDocument();
  act(() => useFirstLookSeen.setState({ seen: true }));
  expect(
    within(sidebar).queryByRole("link", { name: /First look/ }),
  ).not.toBeInTheDocument();
});

describe("Notes: easy cleanup", () => {
  const DAY = 86_400_000;
  /** Three old notes in shop-api's memory, written 200 days ago. */
  const oldNotes = (): KnowledgeItemView[] => {
    const base = fixtureRule(NOTE);
    return [1, 2, 3].map((n) => ({
      ...base,
      id: `old-${n}`,
      text: `Old note ${n} about the release train`,
      source: { ...base.source, path: `${base.source.path}.old${n}.md` },
      writtenAt: new Date(Date.now() - 200 * DAY).toISOString(),
      addedAt: new Date(Date.now() - 300 * DAY).toISOString(),
      memoryType: "project",
    }));
  };

  it("deletes the notes not changed in 90 days in four clicks: filter, pick all, Remove, confirm", async () => {
    fakeBridge();
    withMoreRules(oldNotes);
    open("/knowledge?type=notes");
    await ready();
    // 1. The filter.
    await pickFilter(/^Not changed in 90 days \d+$/);
    await waitFor(() =>
      expect(ruleTexts().every((t) => t.startsWith("Old note"))).toBe(true),
    );
    expect(ruleTexts()).toHaveLength(3);
    // 2. Every row shown, from the box at the top of the list.
    fireEvent.click(screen.getByRole("checkbox", { name: "Pick all 3 shown" }));
    expect(pickBar()).toHaveAccessibleName("3 picked");
    expect(region('aside[aria-label="Picked memories"]').textContent).toContain(
      "Picked memories",
    );
    // 3. Remove, 4. the red confirm, which says what it deletes.
    fireEvent.click(within(pickBar()).getByRole("button", { name: /Remove/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText(
        "Deletes the 3 memory files. You can undo this in Changes.",
      ),
    ).toBeInTheDocument();
    await confirmRemove("Delete 3 memories");
    await waitFor(() =>
      expect(calls("post", "/knowledge/items/bulk")).toEqual([
        expect.objectContaining({
          body: { ids: ["old-1", "old-2", "old-3"], action: "delete" },
        }),
      ]),
    );
  });

  it("a group's head picks every row in it", async () => {
    withMoreRules(oldNotes);
    open("/knowledge?type=notes");
    await ready();
    const box = within(head("shop-web")).getByRole("checkbox");
    fireEvent.click(box);
    // Its three notes and the three old ones.
    expect(pickBar()).toHaveAccessibleName("6 picked");
    fireEvent.click(box);
    // A second click on the head clears them.
    expect(box).toHaveAttribute("data-state", "unchecked");
  });

  it("orders by Oldest, and every note row says how old it is", async () => {
    withMoreRules(oldNotes);
    open("/knowledge?type=notes&sort=oldest");
    await ready();
    const texts = ruleTexts();
    expect(texts.indexOf("Old note 1 about the release train")).toBeLessThan(
      texts.indexOf(NOTE),
    );
    expect(
      within(rowOf("Old note 1 about the release train")).getByText("6mo"),
    ).toBeInTheDocument();
  });

  it("a note's panel: its age, plain words on who reads it, one primary to make it a rule, and a Give for each agent missing it", async () => {
    fakeBridge();
    withMoreRules(oldNotes);
    open("/knowledge?type=notes&item=old-1");
    await ready();
    const sheet = panel();
    expect(
      within(sheet).getByText(/^Added .* · changed 6 months ago/),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByText(/^Only Claude Code reads this\./),
    ).toBeInTheDocument();
    expect(within(sheet).queryByText(/so every agent can use it/)).toBeNull();
    const missing = within(sheet).getAllByRole("button", { name: /^Give to / });
    expect(missing.length).toBeGreaterThan(1);
    fireEvent.click(
      within(sheet).getByRole("button", {
        name: "Make this a rule for every agent",
      }),
    );
    await waitFor(() =>
      expect(relocated()).toEqual([
        expect.objectContaining({
          ids: ["old-1"],
          to: { kind: "every-agent" },
        }),
      ]),
    );
  });
});
