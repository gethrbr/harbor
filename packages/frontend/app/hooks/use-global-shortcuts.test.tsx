import { renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { GO_TO, useGlobalShortcuts } from "./use-global-shortcuts";

function where(): () => string {
  const { result } = renderHook(
    () => {
      useGlobalShortcuts();
      const location = useLocation();
      return `${location.pathname}${location.search}`;
    },
    {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={["/threads"]}>{children}</MemoryRouter>
      ),
    },
  );
  return () => result.current;
}

const key = (name: string): boolean => {
  const press = new KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(press);
  return press.defaultPrevented;
};

describe("G then a letter", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("opens each page in the sidebar", async () => {
    const at = where();
    key("g");
    expect(key("f")).toBe(true);
    await waitFor(() => expect(at()).toBe("/fix"));
    // The prefix waits a tick before it lets go of its second key.
    await new Promise((done) => setTimeout(done, 0));
    key("g");
    key("m");
    await waitFor(() => expect(at()).toBe("/knowledge?type=learnings"));
  });

  it("swallows a second key that maps nowhere", () => {
    const at = where();
    key("g");
    expect(key("z")).toBe(true);
    expect(at()).toBe("/threads");
  });

  it("has one letter per page, none taken twice", () => {
    expect(Object.keys(GO_TO).sort()).toEqual(["f", "h", "m", "p", "s", "t"]);
  });
});
