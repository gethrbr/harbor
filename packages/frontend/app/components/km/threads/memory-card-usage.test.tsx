import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { ContextMeter, contextTooltip } from "./context-meter";
import { MemoryCard } from "./memory-card";
import {
  type AgentThread,
  contextLabel,
  contextShare,
  costLabel,
  type ThreadUsage,
  tokensLabel,
  usageTokensLabel,
} from "./model";

const thread: AgentThread = {
  id: "t1",
  vendor: "claude",
  originUrl: null,
  repo: "harbor",
  branch: null,
  cwd: "/Users/me/harbor",
  at: "2026-12-11T14:00:00",
  prompts: [],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const usage: ThreadUsage = {
  input: 100_000,
  output: 48_000,
  cacheRead: 1_000_000,
  cacheWrite: 100_000,
  models: ["claude-opus-5-5"],
  estimatedCostUsd: 3.4,
  pricesAsOf: "2026-12-11",
  turns: [],
  context: { used: 84_000, window: 200_000, model: "claude-opus-5-5" },
};

function show(value: ThreadUsage | null | undefined): HTMLElement {
  render(
    <MemoryRouter>
      <MemoryCard
        thread={thread}
        learned={[]}
        blocked={[]}
        memory={null}
        elsewhere={[]}
        now={new Date("2026-12-11T15:00:00")}
        bare
        usage={value}
      />
    </MemoryRouter>,
  );
  return screen.getByRole("region", { name: "Thread" });
}

describe("MemoryCard usage", () => {
  it("shows the context, tokens in (cached too) and out, and on an API key the cost with its estimate note", () => {
    const facts = show({ ...usage, billing: "api" });
    expect(within(facts).getByText("Context")).toBeTruthy();
    expect(within(facts).getByText("84K of 200K (42%)")).toBeTruthy();
    expect(within(facts).getByText("Tokens")).toBeTruthy();
    expect(
      within(facts).getByText("1.2M in (1M cached), 48K out"),
    ).toBeTruthy();
    expect(within(facts).getByText("Cost")).toBeTruthy();
    const cost = within(facts).getByText("about $3.40");
    expect(cost.getAttribute("title")).toContain("An estimate at list prices");
    expect(cost.className).not.toContain("truncate");
  });

  it("names a figure of unknown billing the API price equivalent, never a cost", () => {
    for (const billing of [null, undefined]) {
      const facts = show({ ...usage, billing });
      expect(within(facts).queryByText("Cost")).toBeNull();
      expect(within(facts).getByText("API price")).toBeTruthy();
      expect(
        within(facts).getByText("about $3.40").getAttribute("title"),
      ).toMatch(/^API price equivalent: .* not money spent/);
      cleanup();
    }
  });

  it("on a plan shows its limits instead of a dollar figure, warning past 80%", () => {
    const facts = show({
      ...usage,
      billing: "subscription",
      limits: [
        {
          label: "5-hour limit",
          usedPercent: 42,
          windowMinutes: 300,
          resetsAt: new Date("2026-12-11T18:10:00").toISOString(),
        },
        {
          label: "Weekly limit",
          usedPercent: 86.4,
          windowMinutes: 10080,
          resetsAt: new Date("2026-12-14T09:00:00").toISOString(),
        },
        // Reset before now: its old figure says nothing.
        {
          label: "Daily limit",
          usedPercent: 99,
          windowMinutes: 1440,
          resetsAt: new Date("2026-12-11T14:00:00").toISOString(),
        },
      ],
    });
    expect(within(facts).queryByText(/\$/)).toBeNull();
    expect(within(facts).queryByText("Cost")).toBeNull();
    expect(within(facts).getByText("5-hour limit")).toBeTruthy();
    const hour = within(facts).getByText("42% used, resets 6:10 PM");
    expect(hour.className).not.toContain("text-status-warning");
    expect(within(facts).getByText("86% used, resets Mon").className).toContain(
      "text-status-warning",
    );
    expect(within(facts).queryByText("Daily limit")).toBeNull();
  });

  it("on a plan with no limits known says it quietly, with no dollar figure", () => {
    const facts = show({ ...usage, billing: "subscription", limits: null });
    expect(within(facts).queryByText(/\$/)).toBeNull();
    expect(
      within(facts).getByText("On your Claude plan, not billed per token"),
    ).toBeTruthy();
  });

  it("shows tokens but no cost when the model has no price", () => {
    const facts = show({ ...usage, estimatedCostUsd: null });
    expect(
      within(facts).getByText("1.2M in (1M cached), 48K out"),
    ).toBeTruthy();
    expect(within(facts).queryByText("Cost")).toBeNull();
  });

  it("leaves the context row out when the window is not known", () => {
    const facts = show({
      ...usage,
      context: { used: 84_000, window: null, model: null },
    });
    expect(within(facts).queryByText("Context")).toBeNull();
  });

  it("turns the context row to the warning colour past 80%", () => {
    const facts = show({
      ...usage,
      context: { used: 170_000, window: 200_000, model: null },
    });
    expect(within(facts).getByText("170K of 200K (85%)").className).toContain(
      "text-status-warning",
    );
  });

  it("says nothing about usage while it is unknown", () => {
    const facts = show(null);
    expect(within(facts).queryByText("Tokens")).toBeNull();
    expect(within(facts).queryByText("Cost")).toBeNull();
    expect(within(facts).queryByText("Context")).toBeNull();
  });
});

describe("usage words", () => {
  it("shortens token counts", () => {
    expect([950, 1_200, 48_000, 999_999, 1_234_567].map(tokensLabel)).toEqual([
      "950",
      "1.2K",
      "48K",
      "1M",
      "1.2M",
    ]);
    expect(usageTokensLabel(usage)).toBe("1.2M in (1M cached), 48K out");
    expect(usageTokensLabel({ ...usage, cacheRead: 0 })).toBe(
      "200K in, 48K out",
    );
  });

  it("gives a cost short, the estimate left to its note", () => {
    expect(costLabel(162.37)).toBe("about $162.37");
    expect(costLabel(0.004)).toBe("under $0.01");
    expect(costLabel(0)).toBe("about $0.00");
    expect(costLabel(null)).toBeNull();
  });

  it("says the context as a share of the window, or nothing when it is unknown", () => {
    expect(contextLabel(usage.context)).toBe("84K of 200K (42%)");
    expect(contextShare({ used: 300_000, window: 200_000, model: null })).toBe(
      1,
    );
    expect(contextShare({ used: 5, window: null, model: null })).toBeNull();
    expect(contextLabel(null)).toBeNull();
  });
});

describe("ContextMeter", () => {
  it("shows the percent with the tokens in its tooltip", () => {
    render(<ContextMeter context={usage.context} />);
    const meter = screen.getByRole("meter", { name: "Context used" });
    expect(meter.textContent).toBe("42%");
    expect(meter.getAttribute("aria-valuetext")).toBe(
      "Context used: 84K of 200K tokens. The agent compacts or forgets older parts as it fills.",
    );
    expect(meter.className).toContain("text-text-tertiary");
  });

  it("turns to the warning colour past 80%, and hides while the window is unknown", () => {
    const { rerender } = render(
      <ContextMeter
        context={{ used: 170_000, window: 200_000, model: null }}
      />,
    );
    expect(screen.getByRole("meter").className).toContain(
      "text-status-warning",
    );
    rerender(
      <ContextMeter context={{ used: 170_000, window: null, model: null }} />,
    );
    expect(screen.queryByRole("meter")).toBeNull();
    expect(contextTooltip({ used: 1, window: null, model: null })).toBeNull();
  });
});
