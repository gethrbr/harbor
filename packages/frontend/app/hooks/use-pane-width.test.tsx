import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PaneResizeHandle } from "@/components/shared/pane-resize-handle";

import {
  clampPaneWidth,
  PANE_MIN,
  PANE_WIDTH_KEY,
  usePaneWidth,
} from "./use-pane-width";

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

describe("clampPaneWidth", () => {
  it("never goes under the minimum", () => {
    expect(clampPaneWidth(100, 1200)).toBe(PANE_MIN);
    expect(clampPaneWidth(-50, 0)).toBe(PANE_MIN);
  });

  it("never goes over 60% of the content area", () => {
    expect(clampPaneWidth(900, 1000)).toBe(600);
    expect(clampPaneWidth(500, 1000)).toBe(500);
  });

  it("leaves the list room for a rule's words in a narrow window", () => {
    expect(clampPaneWidth(400, 730)).toBe(330);
  });

  it("keeps the minimum when the area is too narrow for 60%", () => {
    expect(clampPaneWidth(400, 400)).toBe(PANE_MIN);
  });

  it("caps only the minimum before the area is measured", () => {
    expect(clampPaneWidth(2000, 0)).toBe(2000);
  });
});

describe("usePaneWidth", () => {
  it("opens at the pane's own default until the person drags", () => {
    const { result } = renderHook(() => usePaneWidth(360));
    expect(result.current.width).toBe(360);
    expect(result.current.columns(true)).toEqual({
      gridTemplateColumns: "minmax(0,1fr) 360px",
    });
    expect(result.current.columns(false)).toEqual({
      gridTemplateColumns: "minmax(0,1fr)",
    });
  });

  it("remembers a new width under one key, for every pane", () => {
    const first = renderHook(() => usePaneWidth(360));
    act(() => first.result.current.resize(512));
    expect(first.result.current.width).toBe(512);
    expect(window.localStorage.getItem(PANE_WIDTH_KEY)).toBe("512");
    // Another pane, with another default, opens at the same width.
    const other = renderHook(() => usePaneWidth(420));
    expect(other.result.current.width).toBe(512);
  });

  it("clamps what it is given before remembering it", () => {
    const { result } = renderHook(() => usePaneWidth(360));
    act(() => result.current.resize(10));
    expect(result.current.width).toBe(PANE_MIN);
    expect(window.localStorage.getItem(PANE_WIDTH_KEY)).toBe(String(PANE_MIN));
  });

  it("resets to the default and forgets the saved width", () => {
    window.localStorage.setItem(PANE_WIDTH_KEY, "700");
    const { result } = renderHook(() => usePaneWidth(384));
    expect(result.current.width).toBe(700);
    act(() => result.current.reset());
    expect(result.current.width).toBe(384);
    expect(window.localStorage.getItem(PANE_WIDTH_KEY)).toBeNull();
  });

  it("ignores a saved value that is not a width", () => {
    window.localStorage.setItem(PANE_WIDTH_KEY, "wide");
    const { result } = renderHook(() => usePaneWidth(360));
    expect(result.current.width).toBe(360);
  });
});

function Pane({ defaultWidth = 360 }: { defaultWidth?: number }) {
  const pane = usePaneWidth(defaultWidth);
  return (
    <div
      ref={pane.containerRef}
      className="relative"
      style={pane.columns(true)}
    >
      <main />
      <aside />
      <PaneResizeHandle pane={pane} />
    </div>
  );
}

describe("PaneResizeHandle", () => {
  it("is a keyboard separator: arrows move it 16px", () => {
    render(<Pane />);
    const handle = screen.getByRole("separator", {
      name: "Resize the side panel",
    });
    expect(handle).toHaveAttribute("aria-orientation", "vertical");
    expect(handle).toHaveAttribute("aria-valuenow", "360");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle).toHaveAttribute("aria-valuenow", "376");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle).toHaveAttribute("aria-valuenow", "344");
  });

  it("drags wider to the left, stops text selection, and resets on double-click", () => {
    render(<Pane />);
    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { button: 0, clientX: 800, pointerId: 1 });
    expect(document.body.style.userSelect).toBe("none");
    fireEvent.pointerMove(handle, { clientX: 700, pointerId: 1 });
    expect(handle).toHaveAttribute("aria-valuenow", "460");
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(document.body.style.userSelect).toBe("");
    expect(window.localStorage.getItem(PANE_WIDTH_KEY)).toBe("460");
    fireEvent.doubleClick(handle);
    expect(handle).toHaveAttribute("aria-valuenow", "360");
    expect(window.localStorage.getItem(PANE_WIDTH_KEY)).toBeNull();
  });
});
