import { useRef } from "react";

import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  FIND_EVENT,
  findCount,
  findMatches,
  stepIndex,
  ThreadFind,
} from "./thread-find";

function chat(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}

describe("findMatches", () => {
  it("finds every match across the chat in reading order, case ignored", () => {
    const root = chat(
      "<p>Fix the login</p><p>The LOGIN page and <b>login</b> again: loginlogin</p>",
    );
    const found = findMatches(root, "login");
    expect(found.map((range) => range.toString())).toEqual([
      "login",
      "LOGIN",
      "login",
      "login",
      "login",
    ]);
  });

  it("finds nothing for empty words, and skips what is marked out", () => {
    const root = chat(
      "<p>login</p><div data-find-skip><input /><span>login</span></div>",
    );
    expect(findMatches(root, "  ")).toEqual([]);
    expect(findMatches(root, "login")).toHaveLength(1);
  });
});

describe("findCount and stepIndex", () => {
  it("says where you are", () => {
    expect(findCount("", 4, 0)).toBe("");
    expect(findCount("x", 0, 0)).toBe("No matches");
    expect(findCount("x", 12, 2)).toBe("3 of 12");
  });

  it("goes round at either end", () => {
    expect(stepIndex(0, 3, -1)).toBe(2);
    expect(stepIndex(2, 3, 1)).toBe(0);
    expect(stepIndex(1, 3, 1)).toBe(2);
    expect(stepIndex(0, 0, 1)).toBe(0);
  });
});

function Harness(): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div className="relative">
      <div ref={ref}>
        <p>Run the tests</p>
        <p>The tests pass. More tests later.</p>
      </div>
      <ThreadFind rootRef={ref} />
    </div>
  );
}

describe("ThreadFind", () => {
  it("opens on Cmd+F's event, counts, steps with Enter and Shift+Enter, and Esc closes", () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<Harness />);
    expect(screen.queryByRole("search")).toBeNull();
    act(() => {
      window.dispatchEvent(new CustomEvent(FIND_EVENT));
    });
    const field = screen.getByRole("textbox", { name: "Find in this chat" });
    fireEvent.change(field, { target: { value: "tests" } });
    expect(screen.getByText("1 of 3")).toBeTruthy();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText("2 of 3")).toBeTruthy();
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(screen.getByText("3 of 3")).toBeTruthy();
    fireEvent.change(field, { target: { value: "nothing like it" } });
    expect(screen.getByText("No matches")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Next match (Enter)" })
        .hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("Esc still closes it after the cursor left it, and puts the cursor back where it was", () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<Harness />);
    const box = document.createElement("textarea");
    const pane = document.createElement("div");
    pane.tabIndex = -1;
    document.body.append(box, pane);
    box.focus();
    act(() => {
      window.dispatchEvent(new CustomEvent(FIND_EVENT));
    });
    expect(screen.getByRole("search")).toBeTruthy();
    // The cursor moves to the chat, as a click there or F6 does.
    pane.focus();
    fireEvent.keyDown(pane, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(box);
    box.remove();
    pane.remove();
  });

  it("leaves Esc to another field that has the cursor", () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<Harness />);
    act(() => {
      window.dispatchEvent(new CustomEvent(FIND_EVENT));
    });
    const other = document.createElement("input");
    document.body.append(other);
    other.focus();
    fireEvent.keyDown(other, { key: "Escape" });
    expect(screen.getByRole("search")).toBeTruthy();
    other.remove();
  });
});
