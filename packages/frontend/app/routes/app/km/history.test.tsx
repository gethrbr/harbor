// `/changes`: how many changes, then each change in plain words with its undo.
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeApi, renderAt } from "@/components/km/test-kit";
import type { Change, HistoryEntry } from "@/lib/api/knowledge-contract";

import HistoryRoute from "./history";

const hoisted = vi.hoisted(() => ({ api: null as unknown }));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));

beforeEach(() => {
  hoisted.api = fakeApi();
  // The fixture's two changes are on 2 and 3 December.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-06T12:00:00Z") });
});

describe("Changes", () => {
  it("says how many changes Harbor made, and that each can be undone", async () => {
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Changes" }),
    ).toBeInTheDocument();
    expect(screen.getByText("2 changes this week.")).toBeInTheDocument();
    // The bar says what the page holds, so the body does not say it again.
    expect(screen.queryByText(/^Every change/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(2);
  });

  it("says what Changes holds even when it is empty, not only Needs you decisions", async () => {
    const base = api();
    hoisted.api = {
      ...base,
      get: (async (url: string, ...rest: unknown[]) =>
        url === "/knowledge/history"
          ? { data: [] }
          : (base.get as (u: string, ...r: unknown[]) => unknown)(
              url,
              ...rest,
            )) as Api["get"],
    };
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    expect(
      await screen.findByText("Nothing has changed yet"),
    ).toBeInTheDocument();
    // Every change made in Harbor shows here, not only To fix decisions
    // (fresh-eyes F8).
    expect(
      screen.getByText(
        /^When you change a rule, a memory or a skill in Harbor, or take a fix from .*, it shows here with an Undo/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/When you decide something in Needs you/),
    ).toBeNull();
  });

  it("names what each change did in plain words", async () => {
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    expect(
      await screen.findByText("Changed a rules file in docs"),
    ).toBeInTheDocument();
    expect(screen.getByText("Added a block")).toBeInTheDocument();
    // The file change undoes in the Harbor app (turned off here); the block undoes here.
    const undos = screen.getAllByRole("button", { name: "Undo" });
    expect(undos.map((b) => (b as HTMLButtonElement).disabled).sort()).toEqual([
      false,
      true,
    ]);
  });

  it("says how many skills a cleanup turned off, not that it changed nothing", async () => {
    const off = (path: string, skill: string): Change => ({
      type: "skill-setting",
      path,
      skill,
      value: "off",
      before: null,
    });
    const entry: HistoryEntry = {
      id: "h-skills",
      at: "2026-12-05T14:03:00Z",
      findingId: "cost-skills",
      summary: "Turn them off: 3 skills not used in 30 days",
      // One user-wide file and one project's: no single project to name.
      changes: [
        off("/Users/me/.claude/settings.json", "demo-video"),
        off("/Users/me/code/docs/.claude/settings.local.json", "gestures"),
        off("/Users/me/code/docs/.claude/settings.local.json", "break-ui"),
      ],
      undo: [],
      undoneAt: null,
    };
    const base = api();
    hoisted.api = {
      ...base,
      get: (async (url: string, ...rest: unknown[]) =>
        url === "/knowledge/history"
          ? { data: [entry] }
          : (base.get as (u: string, ...r: unknown[]) => unknown)(
              url,
              ...rest,
            )) as Api["get"],
    };
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    expect(await screen.findByText("Turned off 3 skills")).toBeInTheDocument();
    expect(screen.queryByText(/Changed nothing on disk/)).toBeNull();
  });
});
