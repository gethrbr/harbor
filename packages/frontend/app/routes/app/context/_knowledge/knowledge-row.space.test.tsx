import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { KnowledgeListRow, SPACE_COLUMN } from "./knowledge-row";
import type { KnowledgeRow } from "./knowledge-rows";

const ROW: KnowledgeRow = {
  id: "c1",
  kind: "RULE",
  title: "Ship the migration and the backfill together.",
  status: "ACTIVE",
  scopeLevel: "PROJECT",
  spaceId: "p1",
  spaceIds: ["p1", "p2"],
  spaceNames: ["Platform", "Frontend"],
  createdAt: "2026-01-01T00:00:00.000Z",
  measurable: true,
  addedBy: null,
  search: "migration",
  entity: { type: "convention", data: { id: "c1" } as never },
};

function renderRow(row: KnowledgeRow) {
  return render(
    <table>
      <tbody>
        <KnowledgeListRow
          row={row}
          editable
          canOpen
          selectable
          selected={false}
          actions={[]}
          onOpen={vi.fn()}
          onToggleSelect={vi.fn()}
          onShiftSelect={vi.fn()}
        />
      </tbody>
    </table>,
  );
}

const openTooltip = (label: string): void => {
  // The exact name, because the title and the checkbox are buttons in the
  // same row.
  fireEvent.focus(screen.getByRole("button", { name: label }));
};

describe("the Space column", () => {
  it("counts the Spaces beyond the one it names", () => {
    renderRow(ROW);

    expect(screen.getByText("Platform")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
  });

  it("names the others on hover", async () => {
    renderRow(ROW);
    openTooltip("Filed in Platform and Frontend");

    const tip = await screen.findByRole("tooltip");
    expect(within(tip).getByText("Filed in")).toBeInTheDocument();
    expect(within(tip).getByText("Frontend")).toBeInTheDocument();
  });

  it("counts a Space it cannot name, and says so", async () => {
    renderRow({ ...ROW, spaceIds: ["p1", "p2"], spaceNames: ["Platform"] });
    openTooltip("Filed in Platform and 1 more Space");

    expect(screen.getByText("+1")).toBeInTheDocument();
    const tip = await screen.findByRole("tooltip");
    expect(
      within(tip).getByText(/1 more Space you cannot see/),
    ).toBeInTheDocument();
  });

  it("leaves a single-Space row inert: no count, no tab stop", () => {
    renderRow({ ...ROW, spaceIds: ["p1"], spaceNames: ["Platform"] });

    expect(screen.queryByText(/^\+\d+$/)).not.toBeInTheDocument();
    const cell = screen.getByText("Platform").closest("td") as HTMLElement;
    expect(cell.querySelector("[tabindex]")).toBeNull();
  });
});

describe("A /knowledge row below md", () => {
  it("hides the Space cell", () => {
    renderRow({ ...ROW, spaceIds: ["p1"], spaceNames: ["Platform"] });

    const cell = screen.getByText("Platform").closest("td") as HTMLElement;
    expect(cell.className.split(" ")).toEqual(
      expect.arrayContaining(SPACE_COLUMN.split(" ")),
    );
  });

  it("draws Kind as its glyph and keeps the word for a screen reader", () => {
    renderRow(ROW);

    const word = screen.getByText("Rule");
    expect(word.className.split(" ")).toEqual(
      expect.arrayContaining(["sr-only", "md:not-sr-only"]),
    );
    // The control: the cell stays, only the word goes.
    expect(word.closest("td")?.className).not.toContain("hidden");
  });
});
