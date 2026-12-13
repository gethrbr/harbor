import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { SIDE_DOCKED_KEY, useSideDocked } from "./use-side-docked";

describe("useSideDocked", () => {
  afterEach(() => window.localStorage.clear());

  it("shows the side column until it is hidden", () => {
    const { result } = renderHook(() => useSideDocked());
    expect(result.current[0]).toBe(true);
  });

  it("hides it, keeps the choice, and shows it again", () => {
    const first = renderHook(() => useSideDocked());
    act(() => first.result.current[1]());
    expect(first.result.current[0]).toBe(false);
    expect(window.localStorage.getItem(SIDE_DOCKED_KEY)).toBe("hidden");

    const reopened = renderHook(() => useSideDocked());
    expect(reopened.result.current[0]).toBe(false);
    act(() => reopened.result.current[1]());
    expect(reopened.result.current[0]).toBe(true);
    expect(window.localStorage.getItem(SIDE_DOCKED_KEY)).toBeNull();
  });
});
