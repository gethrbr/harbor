import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  BAR_HOME,
  clampBarOffset,
  readBarOffset,
  useDraggableBar,
  writeBarOffset,
} from "./floating-bar";

const ROOM = { paneWidth: 600, paneHeight: 800, barWidth: 400, barHeight: 46 };

describe("the floating bar's clamp", () => {
  it("keeps the bar inside its pane on every side", () => {
    // (600 - 400) / 2 - 8 = 92 to a side; 800 - 46 - 16 - 8 = 730 up.
    expect(clampBarOffset({ x: 500, y: -2000 }, ROOM)).toEqual({
      x: 92,
      y: -730,
    });
    expect(clampBarOffset({ x: -500, y: 300 }, ROOM)).toEqual({ x: -92, y: 0 });
  });

  it("leaves a spot already inside alone", () => {
    expect(clampBarOffset({ x: 40, y: -120 }, ROOM)).toEqual({
      x: 40,
      y: -120,
    });
  });

  it("pins the bar to the middle when the pane is narrower than it", () => {
    expect(
      clampBarOffset({ x: 80, y: 0 }, { ...ROOM, paneWidth: 380 }),
    ).toEqual({ x: 0, y: 0 });
  });
});

describe("the floating bar's place", () => {
  afterEach(() => window.localStorage.clear());

  it("is remembered per page, and home is never stored", () => {
    writeBarOffset("/knowledge", { x: 30, y: -200 });
    expect(readBarOffset("/knowledge")).toEqual({ x: 30, y: -200 });
    expect(readBarOffset("/fix")).toEqual(BAR_HOME);
    writeBarOffset("/knowledge", BAR_HOME);
    expect(window.localStorage.length).toBe(0);
  });

  it("starts at home when the saved value is not a place", () => {
    window.localStorage.setItem("harbor.pick-bar./fix", '{"x":"left"}');
    expect(readBarOffset("/fix")).toEqual(BAR_HOME);
  });

  it("goes back home on a double click on its grip, and forgets the spot", () => {
    writeBarOffset("/knowledge", { x: 30, y: -200 });
    const { result } = renderHook(() => useDraggableBar("/knowledge"));
    expect(result.current.offset).toEqual({ x: 30, y: -200 });
    act(() => result.current.grip.onDoubleClick());
    expect(result.current.offset).toEqual(BAR_HOME);
    expect(readBarOffset("/knowledge")).toEqual(BAR_HOME);
    expect(window.localStorage.length).toBe(0);
  });
});
