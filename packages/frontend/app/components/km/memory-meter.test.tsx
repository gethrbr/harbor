import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MemoryMeter, MemoryMeterWindow } from "@/lib/api/memory-meter";

import { MemoryMeterStrip, meterStats } from "./memory-meter";

const useMemoryMeter = vi.fn();
vi.mock("@/lib/api/memory-meter", () => ({
  useMemoryMeter: () => useMemoryMeter(),
}));

const reading = (
  days: 7 | 30,
  over: Partial<MemoryMeterWindow> = {},
): MemoryMeterWindow => ({
  days,
  rulesRepeated: 0,
  mistakesBlocked: { denied: 0, asked: 0 },
  correctionsLearned: { captures: 0, preferences: 0 },
  ...over,
});

const meter = (
  week: Partial<MemoryMeterWindow>,
  month: Partial<MemoryMeterWindow>,
  over: Partial<MemoryMeter> = {},
): MemoryMeter => ({
  asOf: "2026-12-11T12:00:00.000Z",
  windows: [reading(7, week), reading(30, month)],
  trackingSince: "2026-11-01T00:00:00.000Z",
  truncated: false,
  ...over,
});

const busy = meter(
  {
    rulesRepeated: 4,
    mistakesBlocked: { denied: 1, asked: 0 },
    correctionsLearned: { captures: 1, preferences: 0 },
  },
  {
    rulesRepeated: 12,
    mistakesBlocked: { denied: 2, asked: 3 },
    correctionsLearned: { captures: 6, preferences: 2 },
  },
);

describe("meterStats", () => {
  it("shows 30 days with the last 7 beside it", () => {
    const stats = meterStats(busy, "home");
    expect(stats?.map((stat) => [stat.label, stat.value, stat.detail])).toEqual(
      [
        ["Rules repeated for you", "12", "30 days, 4 in the last 7"],
        ["Mistakes blocked", "5", "30 days, 1 in the last 7"],
        ["Corrections learned", "8", "30 days, 1 in the last 7"],
      ],
    );
  });

  it("says what each number is made of", () => {
    const [, stops, learned] = meterStats(busy, "home") ?? [];
    expect(stops?.info).toContain("2 refused and 3 held for your OK");
    expect(learned?.info).toContain("6 learnings and 2 preferences");
  });

  it("shows nothing when all three are zero over 30 days", () => {
    expect(meterStats(meter({}, {}), "home")).toBeNull();
  });

  it("shows nothing without both windows", () => {
    expect(meterStats({ ...busy, windows: [reading(30)] }, "home")).toBeNull();
  });

  it("never links a figure to the page it sits on", () => {
    const home = meterStats(busy, "home") ?? [];
    const learnings = meterStats(busy, "learnings") ?? [];
    expect(home[0]?.action).toBeUndefined();
    expect(home[2]?.action?.to).toBe("/knowledge?type=learnings");
    expect(learnings[0]?.action?.to).toBe("/home");
    expect(learnings[2]?.action).toBeUndefined();
    expect(learnings[1]?.action?.to).toBe("/blocked");
  });

  it("warns when the oldest sends were cut", () => {
    const [repeated] = meterStats({ ...busy, truncated: true }, "home") ?? [];
    expect(repeated?.info).toContain("may be low");
  });
});

describe("MemoryMeterStrip", () => {
  beforeEach(() => useMemoryMeter.mockReset());

  it("draws the three readings", () => {
    useMemoryMeter.mockReturnValue({ data: busy });
    render(
      <MemoryRouter>
        <MemoryMeterStrip place="learnings" />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole("region", { name: /what memory saved you/i }),
    ).toBeInTheDocument();
    expect(screen.getByText("Rules repeated for you")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /blocked commands/i }),
    ).toHaveAttribute("href", "/blocked");
  });

  it("draws nothing while loading or on an error", () => {
    useMemoryMeter.mockReturnValue({ data: undefined });
    const { container } = render(
      <MemoryRouter>
        <MemoryMeterStrip place="home" />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
