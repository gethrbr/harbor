import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { AtomUsageResponse } from "@/lib/api/context-overview";

import { MeasurementHeader } from "./measurement-header";

const NOW = new Date("2026-10-09T12:00:00.000Z");

function measuredAt(asOf: string | null): AtomUsageResponse {
  return {
    window: "30d",
    windowStart: "2026-09-09T00:00:00.000Z",
    windowEnd: "2026-10-09T00:00:00.000Z",
    surface: null,
    sort: "leastUsed",
    asOf,
    readiness: { daysWithSessions: 30, readyAfterDays: 30, ready: true },
    rows: [],
    total: 0,
    truncated: false,
    excluded: { alwaysOnObservations: 0, nonCitingSessionObservations: 0 },
  } as AtomUsageResponse;
}

describe("MeasurementHeader", () => {
  it("keeps the calm caption for last night's measurement", () => {
    render(
      <MeasurementHeader
        data={measuredAt("2026-10-09T04:35:00.000Z")}
        isLoading={false}
        now={NOW}
      />,
    );
    expect(screen.getByText(/^Usage measured to /)).toBeInTheDocument();
    expect(screen.queryByText(/last session measured/)).not.toBeInTheDocument();
  });

  // Two days to the minute is still inside the line: one missed run.
  it("stays calm at exactly two days", () => {
    render(
      <MeasurementHeader
        data={measuredAt("2026-10-07T12:00:00.000Z")}
        isLoading={false}
        now={NOW}
      />,
    );
    expect(screen.getByText(/^Usage measured to /)).toBeInTheDocument();
  });

  // Its age, in the caption's own quiet tone: an old `asOf` is as often a quiet
  // workspace as a stalled job, so a warning colour would cry wolf.
  it("says its age once the measurement is older than two days", () => {
    render(
      <MeasurementHeader
        data={measuredAt("2026-10-05T04:35:00.000Z")}
        isLoading={false}
        now={NOW}
      />,
    );
    const caption = screen.getByText(
      "Usage counted to the last session measured, 4 days ago",
    );
    expect(caption.className).not.toContain("text-status-warning");
    expect(caption.className).toContain("whitespace-nowrap");
    expect(caption.querySelector("svg")).toBeNull();
    // The exact time is still a hover away.
    expect(caption.getAttribute("title")).toMatch(/^Measured to /);
    expect(screen.queryByText(/^Usage measured to /)).not.toBeInTheDocument();
  });

  it("says nothing was measured rather than warning about nothing", () => {
    render(
      <MeasurementHeader data={measuredAt(null)} isLoading={false} now={NOW} />,
    );
    expect(
      screen.getByText("No measurements yet. Usage is written overnight."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/last session measured/)).not.toBeInTheDocument();
  });
});
