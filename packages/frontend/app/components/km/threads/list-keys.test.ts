import { describe, expect, it } from "vitest";

import { LIST_PAGE, listMove, pageListStep } from "./list-keys";

describe("listMove", () => {
  it("moves one line with the arrows, stopping at the ends", () => {
    expect(listMove("ArrowDown", 0, 3)).toBe(1);
    expect(listMove("ArrowDown", 2, 3)).toBe(2);
    expect(listMove("ArrowUp", 0, 3)).toBe(0);
  });

  it("wraps round the ends when asked, as the box's menus do", () => {
    expect(listMove("ArrowDown", 2, 3, { wrap: true })).toBe(0);
    expect(listMove("ArrowUp", 0, 3, { wrap: true })).toBe(2);
  });

  it("goes a page with PageUp and PageDown, never past the ends", () => {
    expect(listMove("PageDown", 0, 30)).toBe(LIST_PAGE);
    expect(listMove("PageDown", 25, 30)).toBe(29);
    expect(listMove("PageUp", 3, 30)).toBe(0);
    expect(listMove("PageDown", 2, 3, { wrap: true })).toBe(2);
  });

  it("Home and End go to the ends only while nothing is typed", () => {
    expect(listMove("Home", 12, 30)).toBe(0);
    expect(listMove("End", 0, 30)).toBe(29);
    expect(listMove("Home", 12, 30, { query: "gpt" })).toBeNull();
    expect(listMove("End", 0, 30, { query: "gpt" })).toBeNull();
  });

  it("answers null for other keys and an empty list", () => {
    expect(listMove("Enter", 0, 3)).toBeNull();
    expect(listMove("ArrowDown", 0, 0)).toBeNull();
  });
});

describe("pageListStep", () => {
  it("J and K walk the list from anywhere", () => {
    const tab = document.createElement("button");
    expect(pageListStep("j", tab)).toBe(1);
    expect(pageListStep("k", tab)).toBe(-1);
  });

  it("the arrows walk it only when focus is on the page itself", () => {
    const main = document.createElement("main");
    main.id = "main-content";
    expect(pageListStep("ArrowDown", document.body)).toBe(1);
    expect(pageListStep("ArrowUp", main)).toBe(-1);
    expect(pageListStep("ArrowDown", null)).toBe(1);
  });

  it("leaves the arrows to a focused tab, pane or button", () => {
    const tab = document.createElement("button");
    tab.setAttribute("role", "tab");
    const chat = document.createElement("div");
    expect(pageListStep("ArrowDown", tab)).toBe(0);
    expect(pageListStep("ArrowUp", chat)).toBe(0);
    expect(pageListStep("x", document.body)).toBe(0);
  });
});
