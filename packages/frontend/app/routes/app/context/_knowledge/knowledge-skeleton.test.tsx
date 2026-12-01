import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ADDED_COLUMN, KnowledgeListRow, SPACE_COLUMN } from "./knowledge-row";
import type { KnowledgeRow } from "./knowledge-rows";
import { KnowledgeRowsSkeleton } from "./knowledge-skeleton";
import { USAGE_COLUMN, UsageCells } from "./usage-cells";

const ROW = {
  id: "conv_1",
  kind: "RULE",
  title: "Deploys run from main only",
  status: "ACTIVE",
  scopeLevel: "WORKSPACE",
  spaceId: null,
  spaceIds: [],
  spaceNames: [],
  createdAt: "2026-08-11T10:00:00.000Z",
  measurable: true,
  search: "deploys run from main only",
  entity: {
    type: "convention",
    data: { id: "conv_1", body: "Deploys run from main only" },
  },
} as unknown as KnowledgeRow;

const UNMEASURED = { state: "unmeasured", reason: "source" } as const;

const cellsOf = (row: Element): string[] =>
  Array.from(row.querySelectorAll("td")).map((td) => td.className);

describe("The /knowledge placeholder row", () => {
  it("has one cell per column of the row it stands in for", () => {
    const { container } = render(
      <table>
        <KnowledgeRowsSkeleton rows={1} />
        <tbody>
          <KnowledgeListRow
            row={ROW}
            editable
            canOpen
            selectable
            selected={false}
            onToggleSelect={() => {}}
            onShiftSelect={() => {}}
            onOpen={() => {}}
            actions={[]}
            columns={<UsageCells usage={UNMEASURED} />}
          />
        </tbody>
      </table>,
    );

    const [placeholder, real] = Array.from(container.querySelectorAll("tr"));
    expect(cellsOf(placeholder)).toHaveLength(cellsOf(real).length);
  });

  it("keeps the real row's gutter and alignment, so the bars sit where the text will", () => {
    const { container } = render(
      <table>
        <KnowledgeRowsSkeleton rows={1} />
        <tbody>
          <KnowledgeListRow
            row={ROW}
            editable
            canOpen
            selectable
            selected={false}
            onToggleSelect={() => {}}
            onShiftSelect={() => {}}
            onOpen={() => {}}
            actions={[]}
            columns={<UsageCells usage={UNMEASURED} />}
          />
        </tbody>
      </table>,
    );

    const [placeholder, real] = Array.from(container.querySelectorAll("tr"));
    const placeholderCells = cellsOf(placeholder);
    const realCells = cellsOf(real);

    // The checkbox gutter, and the title cell that sets the row's height: both
    // stated in `knowledge-row.tsx` and both copied here rather than guessed.
    expect(placeholderCells[0]).toBe(realCells[0]);
    expect(placeholderCells[1]).toBe(realCells[1]);
    expect(placeholderCells[3]).toContain(SPACE_COLUMN);
    expect(realCells[3]).toContain(SPACE_COLUMN);
    expect(placeholderCells[4]).toContain(ADDED_COLUMN);
    expect(realCells[4]).toContain(ADDED_COLUMN);
    expect(realCells[4]).toContain("text-right");
    for (const index of [5, 6, 7]) {
      expect(placeholderCells[index]).toContain("align-middle");
      expect(realCells[index]).toContain("text-right");
      expect(placeholderCells[index]).toContain(USAGE_COLUMN);
      expect(realCells[index]).toContain(USAGE_COLUMN);
    }
  });

  it("draws a screenful by default and staggers the sweep down it", () => {
    const { container } = render(
      <table>
        <KnowledgeRowsSkeleton />
      </table>,
    );

    const rows = Array.from(container.querySelectorAll("tr"));
    expect(rows).toHaveLength(8);
    // One wave down the list, not eight independent flickers.
    expect(rows[0].getAttribute("style")).toContain("--skeleton-delay: 0s");
    expect(rows[3].getAttribute("style")).toContain("--skeleton-delay: 0.12s");
  });

  it("is decorative: the wait is announced once, by the route", () => {
    const { container } = render(
      <table>
        <KnowledgeRowsSkeleton rows={2} />
      </table>,
    );

    expect(container.querySelector("tbody")).toHaveAttribute("aria-hidden");
    expect(container.querySelector("[role='status']")).toBeNull();
  });
});
