/**
 * The shift-click gesture, tested where it is riskiest: the row is full of real
 * buttons (a Radix checkbox, a `⋯` trigger), and the whole design rests on a
 * CAPTURE-phase handler reaching the click before any of them do. A bubble-phase
 * version of this passes a "does it select?" test and still ticks the box twice.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { KnowledgeListRow } from "./knowledge-row";
import type { KnowledgeRow } from "./knowledge-rows";

const ROW: KnowledgeRow = {
  id: "c1",
  kind: "RULE",
  title: "Always use the tailwind config colours.",
  status: "ACTIVE",
  scopeLevel: "WORKSPACE",
  spaceId: null,
  spaceIds: [],
  spaceNames: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  measurable: true,
  addedBy: null,
  search: "colours",
  entity: { type: "convention", data: { id: "c1" } as never },
};

function renderRow(over: Partial<Parameters<typeof KnowledgeListRow>[0]> = {}) {
  const handlers = {
    onOpen: vi.fn(),
    onToggleSelect: vi.fn(),
    onShiftSelect: vi.fn(),
  };
  const view = render(
    <table>
      <tbody>
        <KnowledgeListRow
          row={ROW}
          editable
          canOpen
          selectable
          selected={false}
          actions={[{ label: "Archive", onSelect: vi.fn() }]}
          {...handlers}
          {...over}
        />
      </tbody>
    </table>,
  );
  // By tag, not by role: the `⋯` trigger inside carries the row's title in its
  // own accessible name, so `getByRole("button", {name})` matches both.
  const row = view.container.querySelector("tr");
  if (!row) throw new Error("the row did not render");
  return { ...handlers, row };
}

const checkbox = () => screen.getByRole("checkbox");

describe("KnowledgeListRow: shift-click", () => {
  it("selects instead of opening the drawer", () => {
    const { row, onOpen, onShiftSelect } = renderRow();

    fireEvent.click(row, { shiftKey: true });
    expect(onShiftSelect).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("leaves the plain click alone", () => {
    const { row, onOpen, onShiftSelect } = renderRow();

    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onShiftSelect).not.toHaveBeenCalled();
  });

  it("claims a click on the checkbox itself, without also toggling it", () => {
    const { onToggleSelect, onShiftSelect } = renderRow();

    fireEvent.click(checkbox(), { shiftKey: true });
    expect(onShiftSelect).toHaveBeenCalledTimes(1);
    expect(onToggleSelect).not.toHaveBeenCalled();
  });

  it("still toggles on an ordinary click of the checkbox", () => {
    const { onToggleSelect, onOpen } = renderRow();

    fireEvent.click(checkbox());
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    // `data-row-action` keeps the box out of the row's open handler.
    expect(onOpen).not.toHaveBeenCalled();
  });

  // The browser's own shift-click behaviour is to extend the text selection,
  // which on a table of paragraph-long bodies paints the page blue.
  it("refuses the default text-selection extension on mousedown", () => {
    const { row } = renderRow();

    const event = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
    });
    fireEvent(row, event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("does nothing on a row whose kind cannot be selected", () => {
    const { row, onOpen, onShiftSelect } = renderRow({ selectable: false });

    fireEvent.click(row, { shiftKey: true });
    expect(onShiftSelect).not.toHaveBeenCalled();
    // The row is still a row: shift or not, it opens.
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("KnowledgeListRow: ⌘/Ctrl-click", () => {
  it("toggles the row instead of opening the drawer", () => {
    const { row, onOpen, onToggleSelect } = renderRow({ selected: true });

    fireEvent.click(row, { metaKey: true });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  // Ctrl is the same gesture off a Mac, and `navigator.platform` is not a thing
  // worth sniffing to decide which modifier a person meant.
  it("accepts Ctrl for the same gesture", () => {
    const { row, onOpen, onToggleSelect } = renderRow();

    fireEvent.click(row, { ctrlKey: true });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("claims a click on the checkbox itself, toggling exactly once", () => {
    const { onToggleSelect } = renderRow();

    fireEvent.click(checkbox(), { metaKey: true });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
  });

  // ⇧⌘-click is a range, not both gestures at once.
  it("stays a range when shift is held as well", () => {
    const { row, onShiftSelect, onToggleSelect } = renderRow();

    fireEvent.click(row, { shiftKey: true, metaKey: true });
    expect(onShiftSelect).toHaveBeenCalledTimes(1);
    expect(onToggleSelect).not.toHaveBeenCalled();
  });

  it("does nothing on a row whose kind cannot be selected", () => {
    const { row, onOpen, onToggleSelect } = renderRow({ selectable: false });

    fireEvent.click(row, { metaKey: true });
    expect(onToggleSelect).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("KnowledgeListRow: the keyboard", () => {
  // jsdom has no Tab, so the order is read off the DOM: what is focusable in
  // this row, in document order, is the order Tab walks it.
  const tabStops = (row: HTMLElement): HTMLElement[] =>
    Array.from(
      row.querySelectorAll<HTMLElement>("button, a[href], input, [tabindex]"),
    ).filter((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled"));

  it("tabs from the checkbox to the title, and Enter on it opens the drawer", () => {
    const { row, onOpen } = renderRow();

    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");

    const title = screen.getByRole("button", { name: ROW.title });
    const stops = tabStops(row);
    expect(stops.indexOf(title)).toBe(stops.indexOf(checkbox()) + 1);

    title.focus();
    expect(title).toHaveFocus();
    // A native `<button>` turns Enter into a click; jsdom does not, so the
    // click is the Enter. What this pins is that the title IS that button,
    // and that its click opens the drawer once, not once per handler.
    expect(title.tagName).toBe("BUTTON");
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.click(title);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("draws no title button on a row the reader cannot open", () => {
    const { row, onOpen } = renderRow({ canOpen: false });

    expect(
      screen.queryByRole("button", { name: ROW.title }),
    ).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("gives the checkbox a 24px target without growing the box", () => {
    renderRow();

    const target = checkbox().parentElement;
    expect(target?.tagName).toBe("LABEL");
    expect(target?.className.split(" ")).toContain("size-6");
    expect(checkbox().className.split(" ")).toEqual(
      expect.arrayContaining(["h-4", "w-4"]),
    );
  });

  it("toggles the checkbox, not the drawer, on a click in its padding", () => {
    const { onToggleSelect, onOpen } = renderRow();

    fireEvent.click(checkbox().parentElement!);
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("KnowledgeListRow: the row menu", () => {
  it("runs the item without opening the drawer", async () => {
    const onArchive = vi.fn();
    const { onOpen } = renderRow({
      actions: [{ label: "Archive", onSelect: onArchive }],
    });

    const trigger = screen.getByRole("button", { name: /^Actions for/ });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));

    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
