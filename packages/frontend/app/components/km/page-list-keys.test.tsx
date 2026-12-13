import { useState } from "react";

import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { usePageListKeys } from "./page-list-keys";

/** Three rows that open a pane, as Skills, Blocked commands and Handoffs do. */
function OpeningList(): React.ReactElement {
  const [open, setOpen] = useState<string | null>(null);
  usePageListKeys({ opens: true });
  return (
    <>
      <input aria-label="Search" />
      <ul>
        {["a", "b", "c"].map((id) => (
          <li key={id}>
            <button
              type="button"
              data-list-row=""
              aria-current={open === id ? "true" : undefined}
              onClick={() => setOpen(id)}
            >
              Row {id}
            </button>
          </li>
        ))}
      </ul>
      <p>Open: {open ?? "none"}</p>
      {open && (
        <button type="button" onClick={() => setOpen(null)}>
          Close
        </button>
      )}
    </>
  );
}

/** Two plain rows with no pane, as Tools and Changes have. */
function PlainList(): React.ReactElement {
  usePageListKeys({ opens: false });
  return (
    <ul>
      <li data-list-row="" tabIndex={-1}>
        One
      </li>
      <li data-list-row="" tabIndex={-1}>
        Two
      </li>
    </ul>
  );
}

const press = (key: string, target: Element = document.body): void => {
  fireEvent.keyDown(target, { key });
};

describe("usePageListKeys", () => {
  it("J and K open the next and the previous row", () => {
    render(<OpeningList />);
    press("j");
    expect(screen.getByText("Open: a")).toBeInTheDocument();
    press("j");
    press("j");
    expect(screen.getByText("Open: c")).toBeInTheDocument();
    press("j");
    expect(screen.getByText("Open: c")).toBeInTheDocument();
    press("k");
    expect(screen.getByText("Open: b")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByText("Row b"));
  });

  it("the arrows move from the page and from a row, not from a field", () => {
    render(<OpeningList />);
    press("ArrowDown");
    expect(screen.getByText("Open: a")).toBeInTheDocument();
    press("ArrowDown", screen.getByText("Row a"));
    expect(screen.getByText("Open: b")).toBeInTheDocument();
    press("ArrowDown", screen.getByLabelText("Search"));
    press("j", screen.getByLabelText("Search"));
    expect(screen.getByText("Open: b")).toBeInTheDocument();
  });

  it("Esc gives focus back to the open row once its pane closes", () => {
    vi.useFakeTimers();
    try {
      render(<OpeningList />);
      press("j");
      press("j");
      screen.getByText("Close").focus();
      press("Escape", screen.getByText("Close"));
      act(() => {
        vi.runAllTimers();
      });
      expect(document.activeElement).toBe(screen.getByText("Row b"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("rows with no pane take focus and open nothing", () => {
    render(<PlainList />);
    press("j");
    expect(document.activeElement).toBe(screen.getByText("One"));
    press("j");
    expect(document.activeElement).toBe(screen.getByText("Two"));
    press("k");
    expect(document.activeElement).toBe(screen.getByText("One"));
  });
});
