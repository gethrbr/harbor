import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MemoryWeekDay } from "@/lib/api/memory-week";

import { dayName, MemoryWeekChart, weekSeries } from "./memory-week";
import type { AgentThread, ThreadDetail } from "./threads/model";
import {
  localDay,
  readWeekTokens,
  tokensByDay,
  WEEK_TOKENS_KEY,
} from "./week-tokens";

const DATES = [
  "2026-12-05",
  "2026-12-06",
  "2026-12-07",
  "2026-12-08",
  "2026-12-09",
  "2026-12-10",
  "2026-12-11",
];

function days(): MemoryWeekDay[] {
  return DATES.map((date, index) => ({
    date,
    chats: index,
    rulesDelivered: index * 10,
    mistakesStopped: index === 6 ? 2 : 0,
    correctionsLearned: index === 3 ? 1 : 0,
  }));
}

const turn = (at: string | null, tokens: number) => ({
  at,
  model: "m",
  estimatedCostUsd: null,
  input: tokens,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
});

function usage(turns: ReturnType<typeof turn>[]): ThreadDetail["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    models: [],
    estimatedCostUsd: null,
    pricesAsOf: "2026-12-01",
    turns,
  };
}

function chat(id: string, at: string): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: null,
    branch: null,
    cwd: null,
    at,
    prompts: [],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
  };
}

afterEach(() => {
  window.localStorage.clear();
});

describe("weekSeries", () => {
  it("draws five lines, tokens waiting until they are read", () => {
    const series = weekSeries(days(), null, "Reading this week's chats");
    expect(series.map((line) => line.label)).toEqual([
      "Chats",
      "Rules delivered",
      "Mistakes stopped",
      "Corrections learned",
      "Tokens used",
    ]);
    expect(series[1]?.values).toEqual([0, 10, 20, 30, 40, 50, 60]);
    expect(series[4]?.values).toBeNull();
    const withTokens = weekSeries(days(), { "2026-12-11": 1200 }, null);
    expect(withTokens[4]?.values).toEqual([0, 0, 0, 0, 0, 0, 1200]);
  });
});

describe("MemoryWeekChart", () => {
  it("says each week total, moves one day across every line, and has a table", () => {
    render(
      <MemoryWeekChart
        dates={DATES}
        series={weekSeries(days(), { "2026-12-11": 2_500_000 }, null)}
      />,
    );
    const section = screen.getByRole("region", { name: "Your last 7 days" });
    // Rules: 0+10+...+60.
    expect(within(section).getByText("210")).toBeTruthy();
    expect(within(section).getByText("2.5M")).toBeTruthy();

    const dec11 = within(section).getByRole("button", {
      name: `Show ${dayName("2026-12-11")}`,
    });
    fireEvent.click(dec11);
    expect(dec11.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(dec11, { key: "ArrowLeft" });
    // Dec 10: 50 rules, shown in the line's row and in the table.
    expect(within(section).getAllByText(dayName("2026-12-10"))).toHaveLength(2);
    expect(within(section).getAllByText("50")).toHaveLength(2);
    fireEvent.keyDown(dec11, { key: "Escape" });
    expect(within(section).getByText("Last 7 days")).toBeTruthy();

    const table = within(section).getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(8);
  });

  it("says why tokens are missing instead of drawing a line", () => {
    render(
      <MemoryWeekChart
        dates={DATES}
        series={weekSeries(
          days(),
          null,
          "Tokens are counted in the Harbor app",
        )}
      />,
    );
    expect(
      screen.getAllByText("Tokens are counted in the Harbor app").length,
    ).toBeGreaterThan(0);
  });
});

describe("week tokens", () => {
  it("adds a chat's turns by the day each prompt was sent", () => {
    const at = new Date(2026, 11, 10, 9, 0);
    const later = new Date(2026, 11, 10, 18, 0);
    expect(
      tokensByDay(
        usage([
          turn(at.toISOString(), 100),
          turn(later.toISOString(), 50),
          turn(null, 999),
        ]),
      ),
    ).toEqual({ [localDay(at)]: 150 });
  });

  it("reads only chats in the week, four at a time, and keeps them for the next visit", async () => {
    const inWeek = new Date(2026, 11, 9, 12).toISOString();
    const old = new Date(2026, 10, 1, 12).toISOString();
    const thread = vi.fn((id: string) =>
      Promise.resolve({
        ok: true as const,
        thread: {
          id,
          vendor: "claude",
          source: "transcript" as const,
          messages: [],
          events: [],
          truncated: false,
          usage: usage([turn(inWeek, 10)]),
        },
      }),
    );
    const threads = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        threads: [chat("a", inWeek), chat("b", inWeek), chat("c", old)],
      }),
    );

    const first = await readWeekTokens({ threads, thread }, DATES);
    expect(first.byDay["2026-12-09"]).toBe(20);
    expect(first).toMatchObject({ chats: 2, read: 2, failed: 0 });
    expect(thread).toHaveBeenCalledTimes(2);
    expect(
      Object.keys(
        JSON.parse(window.localStorage.getItem(WEEK_TOKENS_KEY) ?? "{}"),
      ),
    ).toEqual(["a", "b"]);

    const second = await readWeekTokens({ threads, thread }, DATES);
    expect(second).toMatchObject({ read: 0 });
    expect(second.byDay["2026-12-09"]).toBe(20);
    expect(thread).toHaveBeenCalledTimes(2);
  });

  it("counts a chat it could not read as failed, not as zero work hidden", async () => {
    const at = new Date(2026, 11, 9, 12).toISOString();
    const result = await readWeekTokens(
      {
        threads: () =>
          Promise.resolve({ ok: true as const, threads: [chat("a", at)] }),
        thread: () => Promise.resolve({ ok: false as const, error: "gone" }),
      },
      DATES,
    );
    expect(result.failed).toBe(1);
  });
});
