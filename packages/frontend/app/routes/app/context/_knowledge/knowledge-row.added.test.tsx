import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ADDED_COLUMN, KnowledgeListRow } from "./knowledge-row";
import type { KnowledgeRow } from "./knowledge-rows";

const ROW: KnowledgeRow = {
  id: "c1",
  kind: "RULE",
  title: "Ship the migration and the backfill together.",
  status: "ACTIVE",
  scopeLevel: "WORKSPACE",
  spaceId: null,
  spaceIds: [],
  spaceNames: [],
  createdAt: "2026-10-07T10:00:00.000Z",
  measurable: true,
  addedBy: null,
  search: "migration",
  entity: { type: "convention", data: { id: "c1" } as never },
};

describe("The Added cell", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("says how long ago the row was added, with the date on hover", () => {
    render(
      <table>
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
          />
        </tbody>
      </table>,
    );

    const added = screen.getByText("12d");
    expect(added.tagName).toBe("TIME");
    expect(added).toHaveAttribute("dateTime", ROW.createdAt);
    expect(added.getAttribute("title")).toMatch(/^Added .*2026/);
    // It hides below `md` with the usage columns.
    expect(added.closest("td")?.className).toContain(ADDED_COLUMN);
  });
});
