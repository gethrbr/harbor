import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MIN_CITABLE_SERVES_FOR_ADVICE } from "./atom-usage-join";
import type { MeasuredUsage, UnmeasuredReason } from "./atom-usage-join";
import { DeadWeightNote, USAGE_COLUMN, UsageCells } from "./usage-cells";

/** The cells are `<td>`s, so they need a row to live in. */
const renderCells = (usage: Parameters<typeof UsageCells>[0]["usage"]) =>
  render(
    <table>
      <tbody>
        <tr>
          <UsageCells usage={usage} />
        </tr>
      </tbody>
    </table>,
  );

const measured = (over: Partial<MeasuredUsage> = {}): MeasuredUsage => ({
  state: "measured",
  served: 84,
  citableServed: 51,
  cited: 3,
  lastUsedAt: "2026-08-13T10:00:00.000Z",
  ...over,
});

const UNMEASURED_REASONS: readonly UnmeasuredReason[] = [
  "source",
  "always-on",
  "not-yet-joined",
  "no-observation",
];

describe("UsageCells: an unmeasured row shows no number at all", () => {
  it.each(UNMEASURED_REASONS)("renders three dashes for %s", (reason) => {
    const { container } = renderCells({ state: "unmeasured", reason });

    expect(container.querySelectorAll("td")).toHaveLength(3);
    expect(container.textContent).not.toMatch(/\d/);
    expect(container.textContent).not.toMatch(/never/i);
  });

  it.each(UNMEASURED_REASONS)(
    "binds a real tooltip trigger to each Not tracked for %s",
    (reason) => {
      const { container } = renderCells({ state: "unmeasured", reason });

      const triggers = container.querySelectorAll("td [data-state]");
      expect(triggers).toHaveLength(3);
      for (const trigger of triggers) {
        expect(trigger.textContent).toBe("Not tracked");
      }
    },
  );
});

describe("UsageCells: a measured row", () => {
  it("renders the serve count, the cited PAIR, and the age", () => {
    renderCells(measured());

    expect(screen.getByText("84")).toBeInTheDocument();
    expect(screen.getByText("3 of 51")).toBeInTheDocument();
  });

  it("says never for a rule that was served citably and cited zero times", () => {
    renderCells(measured({ cited: 0, lastUsedAt: null }));

    expect(screen.getByText("never")).toBeInTheDocument();
  });

  it("refuses both the zero and the never when nothing was citable", () => {
    const { container } = renderCells(
      measured({ citableServed: 0, cited: 0, lastUsedAt: null }),
    );

    expect(screen.getByText("84")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/never/i);
    expect(container.textContent).not.toMatch(/\b0\b/);
  });
});

describe("UsageCells: hidden below md", () => {
  it.each([
    ["measured", measured()],
    ["unmeasured", { state: "unmeasured", reason: "source" } as const],
  ])("hides all three %s cells", (_shape, usage) => {
    const { container } = renderCells(usage);
    const cells = Array.from(container.querySelectorAll("td"));
    expect(cells).toHaveLength(3);
    for (const cell of cells) {
      expect(cell.className.split(" ")).toEqual(
        expect.arrayContaining(USAGE_COLUMN.split(" ")),
      );
    }
  });
});

describe("DeadWeightNote: advice only where the evidence supports it", () => {
  it("offers Archive on a rule served citably and never cited", () => {
    render(
      <DeadWeightNote
        usage={measured({ cited: 0, lastUsedAt: null })}
        windowLabel="7 days"
        onRetire={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
    // The sentence names the denominator it is entitled to: the 51 citable
    // serves, not the 84 total.
    expect(screen.getByText(/51/)).toBeInTheDocument();
    expect(screen.getByText(/sessions that reported back/)).toBeInTheDocument();
  });

  it("gives no advice on a row served fewer times than the floor", () => {
    const { container } = render(
      <DeadWeightNote
        usage={measured({ citableServed: 1, cited: 0, lastUsedAt: null })}
        windowLabel="30 days"
        onRetire={() => {}}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("stays silent one serve below the floor and speaks at it", () => {
    const below = render(
      <DeadWeightNote
        usage={measured({
          citableServed: MIN_CITABLE_SERVES_FOR_ADVICE - 1,
          cited: 0,
          lastUsedAt: null,
        })}
        windowLabel="30 days"
        onRetire={() => {}}
      />,
    );
    expect(below.container).toBeEmptyDOMElement();
    below.unmount();

    render(
      <DeadWeightNote
        usage={measured({
          citableServed: MIN_CITABLE_SERVES_FOR_ADVICE,
          cited: 0,
          lastUsedAt: null,
        })}
        windowLabel="30 days"
        onRetire={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
  });

  it("renders nothing once the rule has been cited at all", () => {
    const { container } = render(
      <DeadWeightNote
        usage={measured({ citableServed: 200, cited: 1 })}
        windowLabel="30 days"
        onRetire={() => {}}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when no serve could have been cited", () => {
    const { container } = render(
      <DeadWeightNote
        usage={measured({ citableServed: 0, cited: 0, lastUsedAt: null })}
        windowLabel="7 days"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing for an unmeasured row", () => {
    const { container } = render(
      <DeadWeightNote
        usage={{ state: "unmeasured", reason: "no-observation" }}
        windowLabel="7 days"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
