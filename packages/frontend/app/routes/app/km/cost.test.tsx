// `/cost` (Tools): the server's before and after in the page's one line,
// one button that cuts it when the server offers a way, and the parts as one
// list in plain words.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { busiestRepo, reposOf } from "@/components/km/model";
import { useDecisions } from "@/components/km/session-store";
import { fakeApi, fixtures, renderAt } from "@/components/km/test-kit";
import type { CostResponse, Finding } from "@/lib/api/knowledge-contract";

import CostRoute from "./cost";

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

/** The cost cards with no way to cut, as on a Mac whose rules files are short. */
function withoutCut(list: Finding[]): Finding[] {
  return list.map((finding) =>
    finding.kind === "cost"
      ? {
          ...finding,
          options: finding.options.filter((o) => o.id !== "cut"),
        }
      : finding,
  );
}

async function openCost(): Promise<void> {
  renderAt("/cost", [{ path: "/cost", element: <CostRoute /> }]);
  await screen.findByTestId("cost-note");
}

const note = (): HTMLElement => screen.getByTestId("cost-note");

beforeEach(() => {
  hoisted.api = fakeApi();
  useDecisions.setState({ done: new Set(), last: null });
  vi.clearAllMocks();
});

describe("Before every message", () => {
  it("leads with the server's before and after, and keeps unexplained numbers out", async () => {
    await openCost();
    // The fixture's Claude Code reads 7,974 tokens; after the cut, 4,751.
    expect(note()).toHaveTextContent(
      /^Claude Code reads about 8 pages before every message in \S+\. After the cut: 5 pages\./,
    );
    // The page draws no second title: the bar above names it.
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    expect(screen.queryByText(/% used/)).not.toBeInTheDocument();
    expect(screen.queryByText("Leave it as it is")).not.toBeInTheDocument();
    expect(screen.getByText("Not counted yet")).toBeInTheDocument();
  });

  it("with nothing to cut, says the plain fact with no arrow and no button", async () => {
    hoisted.api = fakeApi({
      findings: withoutCut,
      cost: (cost) => ({
        ...cost,
        cut: { before: 12_100, after: 12_100 },
      }),
    });
    await openCost();
    expect(note()).toHaveTextContent(
      /^Claude Code reads about 12 pages before every message in \S+, even the parts that have nothing to do with what you asked\.$/,
    );
    expect(note()).not.toHaveTextContent("After the cut");
    expect(
      screen.queryByRole("button", { name: /^Cut it/ }),
    ).not.toBeInTheDocument();
  });

  it("the main button is the server's suggested cut, with its detail, and posts it as a decision", async () => {
    // The cut rewrites CLAUDE.md, which only the Harbor app can do.
    const applyChanges = vi.fn(async () => ({ ok: true as const }));
    window.harbor = {
      scanNow: vi.fn(async () => {}),
      applyChanges,
      undo: vi.fn(async () => ({ ok: true as const })),
      openPath: vi.fn(),
    };
    await openCost();
    const button = await screen.findByRole("button", {
      name: "Cut it to under 1 page",
    });
    expect(button.title).toMatch(/^About 0\.8 pages left in CLAUDE\.md/);
    fireEvent.click(button);
    await waitFor(() =>
      expect(
        api()
          .calls.filter((c) => c.method === "post")
          .map((c) => c.url),
      ).toEqual([
        "/knowledge/findings/cost-claude-md/decision",
        "/knowledge/findings/cost-claude-md/applied",
      ]),
    );
    expect(
      await screen.findByText(
        "Cut. Claude Code now reads 5 pages before every message.",
      ),
    ).toBeInTheDocument();
    expect(applyChanges).toHaveBeenCalledTimes(1);
    delete window.harbor;
  });

  it("lists the parts as one list: its columns, the group with its count, a row per part", async () => {
    await openCost();
    const group = screen.getByRole("region", {
      name: "What Claude Code reads today",
    });
    const rows = within(group).getAllByRole("listitem");
    expect(within(group).getByRole("heading")).toHaveTextContent(
      "What Claude Code reads today",
    );
    expect(group).toHaveTextContent(
      `What Claude Code reads today${rows.length}`,
    );
    // Harbor's own part stays, as a group of its own.
    expect(
      screen.getByRole("region", { name: "What Harbor adds" }),
    ).toHaveTextContent(/On \d+ of your last \d+ messages, none did\./);
    // The columns: what loads, its kind, its size, and the row's one action.
    const columns = group.parentElement?.firstElementChild;
    expect(
      [...(columns?.querySelectorAll(":scope > span") ?? [])].map(
        (span) => span.textContent,
      ),
    ).toEqual(["What it loads", "Kind", "Size", ""]);
  });

  it("a part's Manage link goes to the list where it is edited, by its kind", async () => {
    await openCost();
    const group = screen.getByRole("region", {
      name: "What Claude Code reads today",
    });
    const links = within(group).getAllByRole("link", { name: /^Manage / });
    expect(links.length).toBeGreaterThan(0);
    const TO: Record<string, string> = {
      "Rules file": "/knowledge?agent=claude",
      Memory: "/knowledge?type=notes",
      Skills: "/knowledge?type=skills",
    };
    for (const link of links) {
      expect(link).toHaveTextContent(/^Manage$/);
      // The row's own Kind cell says which list the link opens.
      const kind = link.closest("li")?.children[1]?.textContent ?? "";
      expect(link).toHaveAttribute("href", TO[kind]);
    }
    // Tools have no list to edit them in, so their rows carry no link.
    for (const row of within(group).getAllByRole("listitem")) {
      if (row.children[1]?.textContent !== "Tools") continue;
      expect(within(row).queryByRole("link")).toBeNull();
    }
    // Harbor's own part is managed in Learnings.
    expect(
      within(
        screen.getByRole("region", { name: "What Harbor adds" }),
      ).getByRole("link", { name: /^Manage / }),
    ).toHaveAttribute("href", "/knowledge?type=learnings");
  });

  it("offers a cut only to a helper that reads the file", async () => {
    await openCost();
    // The agent switch is shadcn Tabs: Radix picks a tab on mouse down.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Codex" }), {
      button: 0,
    });
    await waitFor(() =>
      expect(note()).toHaveTextContent(
        /^Codex reads about 2 pages before every message in /,
      ),
    );
    expect(
      screen.queryByRole("button", { name: /^Cut it/ }),
    ).not.toBeInTheDocument();
  });
});

describe("Before every message: the bar", () => {
  it("colours each stripe by kind, matches each row's square, and keys the colours", async () => {
    await openCost();
    const stripes = Array.from(
      document.querySelectorAll<HTMLElement>("[data-part]"),
    );
    expect(stripes.length).toBeGreaterThan(0);
    // Every stripe is one of the four kind colours, never a grey.
    for (const stripe of stripes) {
      expect(stripe.className).toMatch(/bg-kind-(rules|memory|tools|skills)/);
      expect(stripe.className).not.toMatch(/bg-text-primary/);
    }
    // The legend names the kinds the bar shows.
    const legend = screen.getByRole("list", { name: "What the colours mean" });
    expect(within(legend).getByText("Rules files")).toBeInTheDocument();
    // A row's square has its stripe's colour.
    const first = stripes[0];
    const kind = /bg-kind-\w+/.exec(first.className)?.[0] ?? "";
    expect(kind).not.toBe("");
    expect(document.querySelectorAll(`li i.${kind}`).length).toBeGreaterThan(0);
  });

  it("names a stripe on hover and dims the others", async () => {
    await openCost();
    const stripes = Array.from(
      document.querySelectorAll<HTMLElement>("[data-part]"),
    );
    const [first, ...rest] = stripes;
    fireEvent.pointerEnter(first);
    fireEvent.focus(first);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/·.*·/);
    for (const other of rest) expect(other.className).toMatch(/opacity-40/);
    fireEvent.pointerLeave(first);
    for (const other of rest) expect(other.className).not.toMatch(/opacity-40/);
  });
});

describe("Before every message: the project", () => {
  /** Records each `GET /cost` repo, and answers for the repo asked for. */
  function recordRepos(): (string | undefined)[] {
    const asked: (string | undefined)[] = [];
    const get = api().get;
    api().get = (async (...args: Parameters<Api["get"]>) => {
      const answer = await get(...args);
      if (args[0] !== "/knowledge/cost") return answer;
      const repoId = args[1]?.params?.repoId;
      asked.push(repoId);
      const cost = answer.data as CostResponse;
      return { data: { ...cost, repoId: repoId ?? cost.repoId } };
    }) as Api["get"];
    return asked;
  }

  it("opens on the busiest project, and picking another refetches it and names it", async () => {
    const asked = recordRepos();
    const items = fixtures.views("multi").items;
    const busiest = busiestRepo(items);
    const other = reposOf(items).find((id) => id !== busiest);
    if (!busiest || !other) throw new Error("the fixture needs two projects");
    await openCost();
    expect(asked).toContain(busiest);
    expect(note()).toHaveTextContent(`before every message in ${busiest}`);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: `Project: ${busiest}` }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(await screen.findByRole("menuitemradio", { name: other }));
    await waitFor(() => expect(asked.at(-1)).toBe(other));
    await waitFor(() =>
      expect(note()).toHaveTextContent(`before every message in ${other}`),
    );
    expect(
      screen.getByRole("button", { name: `Project: ${other}` }),
    ).toBeInTheDocument();
  });

  it("a ?repo= link opens on that project", async () => {
    const asked = recordRepos();
    const items = fixtures.views("multi").items;
    const last = reposOf(items).at(-1);
    if (!last) throw new Error("the fixture needs a project");
    renderAt(`/cost?repo=${encodeURIComponent(last)}`, [
      { path: "/cost", element: <CostRoute /> },
    ]);
    expect(await screen.findByTestId("cost-note")).toHaveTextContent(
      `before every message in ${last}`,
    );
    expect(asked.every((repo) => repo === last)).toBe(true);
  });
});
