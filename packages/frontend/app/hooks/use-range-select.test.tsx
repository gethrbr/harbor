import { useState } from "react";

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useRangeSelect } from "./use-range-select";

const ROWS = ["a", "b", "c", "d", "e"];

/** A list whose rows tick on click and range-tick on shift-click. */
function List({ rows = ROWS }: { rows?: readonly string[] }) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const range = useRangeSelect(rows);

  return (
    <div>
      <span data-testid="selected">{[...selected].join(",")}</span>
      {rows.map((key) => (
        <button
          key={key}
          onClick={(event) => {
            if (event.shiftKey) {
              const reach = range.extendTo(key);
              setSelected((prev) => new Set([...prev, ...reach]));
              return;
            }
            range.anchorAt(key);
            setSelected((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            });
          }}
        >
          {key}
        </button>
      ))}
      <button
        onClick={() => {
          range.clearAnchor();
          setSelected(new Set());
        }}
      >
        clear
      </button>
    </div>
  );
}

const selected = () => screen.getByTestId("selected").textContent;
const click = (key: string, shiftKey = false) =>
  fireEvent.click(screen.getByText(key), { shiftKey });

describe("useRangeSelect", () => {
  it("fills in everything between the anchor and the shift-clicked row", () => {
    render(<List />);
    click("b");
    click("d", true);
    expect(selected()).toBe("b,c,d");
  });

  it("draws the range upwards too", () => {
    render(<List />);
    click("d");
    click("b", true);
    expect(selected()).toBe("d,b,c");
  });

  it("selects only the clicked row when nothing has been anchored yet", () => {
    render(<List />);
    click("c", true);
    expect(selected()).toBe("c");

    // ...and that first shift-click became the anchor, so the next one reaches.
    click("e", true);
    expect(selected()).toBe("c,d,e");
  });

  it("keeps the anchor put, so a second shift-click redraws from the same origin", () => {
    render(<List />);
    click("a");
    click("e", true);
    expect(selected()).toBe("a,b,c,d,e");

    // Still measured from `a`, not from `e`.
    click("c", true);
    expect(selected()).toBe("a,b,c,d,e");
  });

  it("unions into an existing selection rather than replacing it", () => {
    render(<List />);
    click("a");
    click("c");
    click("e", true);
    expect(selected()).toBe("a,c,d,e");
  });

  it("falls back to one row when the anchor has left the rendered list", () => {
    const view = render(<List />);
    click("a");

    // `a` paged away; a range measured from a row nobody can see is not a range
    // the user drew.
    view.rerender(<List rows={["c", "d", "e"]} />);
    click("e", true);
    expect(selected()).toBe("a,e");
  });

  it("forgets the anchor when the selection is cleared", () => {
    render(<List />);
    click("a");
    fireEvent.click(screen.getByText("clear"));

    click("d", true);
    expect(selected()).toBe("d");
  });
});
