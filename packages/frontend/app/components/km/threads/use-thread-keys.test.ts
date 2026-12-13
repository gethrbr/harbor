import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  focusReplyBox,
  focusThreadSearch,
  type KeyPress,
  slotOf,
  threadKeyAction,
  useThreadKeys,
} from "./use-thread-keys";

function press(key: string, extra: Partial<KeyPress> = {}): KeyPress {
  return {
    key,
    code: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...extra,
  };
}

describe("threadKeyAction", () => {
  it("Cmd+F finds in the chat, even while typing; Cmd+Shift+F does not", () => {
    expect(threadKeyAction(press("f", { metaKey: true }), true)).toBe("find");
    expect(threadKeyAction(press("F", { ctrlKey: true }), false)).toBe("find");
    expect(
      threadKeyAction(press("f", { metaKey: true, shiftKey: true }), false),
    ).toBeNull();
    // A plain f is still a letter.
    expect(threadKeyAction(press("f"), false)).toBeNull();
  });

  it("Cmd+1 to 9 open a list place by the key's place, from the box too", () => {
    const one = threadKeyAction(
      press("1", { metaKey: true, code: "Digit1" }),
      true,
    );
    expect(one).toBe("open-1");
    expect(slotOf(one ?? "new")).toBe(1);
    const nine = threadKeyAction(
      press("9", { ctrlKey: true, code: "Digit9" }),
      false,
    );
    expect(slotOf(nine ?? "new")).toBe(9);
    expect(
      threadKeyAction(press("0", { metaKey: true, code: "Digit0" }), false),
    ).toBeNull();
    expect(
      threadKeyAction(
        press("!", { metaKey: true, shiftKey: true, code: "Digit1" }),
        false,
      ),
    ).toBeNull();
    expect(threadKeyAction(press("1", { code: "Digit1" }), false)).toBeNull();
    expect(slotOf("pin")).toBeNull();
  });

  it("Cmd+N or Ctrl+N starts a new chat, even while typing", () => {
    expect(threadKeyAction(press("n", { metaKey: true }), false)).toBe("new");
    expect(threadKeyAction(press("N", { ctrlKey: true }), true)).toBe("new");
    expect(
      threadKeyAction(press("n", { metaKey: true, shiftKey: true }), false),
    ).toBeNull();
    expect(
      threadKeyAction(press("n", { metaKey: true, altKey: true }), false),
    ).toBeNull();
  });

  it("Cmd+Shift+] and [ move between threads by the key's place, from the box too", () => {
    const next = press("}", {
      metaKey: true,
      shiftKey: true,
      code: "BracketRight",
    });
    const previous = press("{", {
      ctrlKey: true,
      shiftKey: true,
      code: "BracketLeft",
    });
    expect(threadKeyAction(next, true)).toBe("next");
    expect(threadKeyAction(previous, false)).toBe("previous");
    // Cmd+[ without Shift belongs to the sidebar.
    expect(
      threadKeyAction(
        press("[", { metaKey: true, code: "BracketLeft" }),
        false,
      ),
    ).toBeNull();
  });

  it("single keys act only outside a field and without a modifier", () => {
    expect(threadKeyAction(press("r"), false)).toBe("reply");
    expect(threadKeyAction(press("/"), false)).toBe("search");
    expect(threadKeyAction(press("p"), false)).toBe("pin");
    expect(threadKeyAction(press("e"), false)).toBe("archive");
    expect(threadKeyAction(press("n"), false)).toBe("rename");
    expect(threadKeyAction(press("F2"), false)).toBeNull();
    for (const key of ["r", "/", "p", "e", "n"]) {
      expect(threadKeyAction(press(key), true)).toBeNull();
      expect(threadKeyAction(press(key, { altKey: true }), false)).toBeNull();
    }
    expect(threadKeyAction(press("R", { shiftKey: true }), false)).toBeNull();
    expect(threadKeyAction(press("x"), false)).toBeNull();
  });

  it("Cmd+L puts the cursor in the box from anywhere, even another field", () => {
    expect(threadKeyAction(press("l", { metaKey: true }), true)).toBe("box");
    expect(threadKeyAction(press("l", { ctrlKey: true }), false)).toBe("box");
    expect(
      threadKeyAction(press("l", { metaKey: true, shiftKey: true }), false),
    ).toBeNull();
  });

  it("opens the box's pickers by the key's place: Cmd+/, Cmd+. and Cmd+Shift+.", () => {
    expect(
      threadKeyAction(press("/", { metaKey: true, code: "Slash" }), true),
    ).toBe("model");
    expect(
      threadKeyAction(press(".", { metaKey: true, code: "Period" }), true),
    ).toBe("mode");
    expect(
      threadKeyAction(
        press(">", { metaKey: true, shiftKey: true, code: "Period" }),
        true,
      ),
    ).toBe("effort");
    expect(
      threadKeyAction(
        press("?", { metaKey: true, shiftKey: true, code: "Slash" }),
        true,
      ),
    ).toBeNull();
  });

  it("Cmd+Alt+B shows or hides the side panel; Ctrl+Tab switches its tab", () => {
    expect(
      threadKeyAction(
        press("∫", { metaKey: true, altKey: true, code: "KeyB" }),
        true,
      ),
    ).toBe("side");
    expect(
      threadKeyAction(press("b", { metaKey: true, code: "KeyB" }), false),
    ).toBeNull();
    expect(threadKeyAction(press("Tab", { ctrlKey: true }), true)).toBe(
      "side-next",
    );
    expect(
      threadKeyAction(press("Tab", { ctrlKey: true, shiftKey: true }), true),
    ).toBe("side-previous");
    expect(threadKeyAction(press("Tab"), false)).toBeNull();
    expect(threadKeyAction(press("Tab", { metaKey: true }), false)).toBeNull();
  });

  it("F6 and Shift+F6 move between places, even while typing", () => {
    expect(threadKeyAction(press("F6"), true)).toBe("region-next");
    expect(threadKeyAction(press("F6", { shiftKey: true }), true)).toBe(
      "region-previous",
    );
    expect(threadKeyAction(press("F6", { metaKey: true }), false)).toBeNull();
  });
});

describe("useThreadKeys", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("runs the action and keeps the key only when something happened", () => {
    const run = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    renderHook(() => useThreadKeys(run));
    const handled = new KeyboardEvent("keydown", {
      key: "r",
      cancelable: true,
    });
    window.dispatchEvent(handled);
    expect(run).toHaveBeenLastCalledWith("reply");
    expect(handled.defaultPrevented).toBe(true);
    const ignored = new KeyboardEvent("keydown", {
      key: "/",
      cancelable: true,
    });
    window.dispatchEvent(ignored);
    expect(run).toHaveBeenLastCalledWith("search");
    expect(ignored.defaultPrevented).toBe(false);
  });

  it("leaves single keys alone while a menu is open, and keys the app already took", () => {
    const run = vi.fn().mockReturnValue(true);
    renderHook(() => useThreadKeys(run));
    const popper = document.createElement("div");
    popper.setAttribute("data-radix-popper-content-wrapper", "");
    document.body.append(popper);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" }));
    expect(run).not.toHaveBeenCalled();
    popper.remove();

    const taken = new KeyboardEvent("keydown", { key: "e", cancelable: true });
    taken.preventDefault();
    window.dispatchEvent(taken);
    expect(run).not.toHaveBeenCalled();
  });

  it("does not move focus behind an open menu, but a tooltip is no menu", () => {
    const run = vi.fn().mockReturnValue(true);
    renderHook(() => useThreadKeys(run));
    const popper = document.createElement("div");
    popper.setAttribute("data-radix-popper-content-wrapper", "");
    document.body.append(popper);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "l", metaKey: true }),
    );
    expect(run).not.toHaveBeenCalled();
    // A tooltip shown on keyboard focus held every key before.
    const tip = document.createElement("span");
    tip.setAttribute("role", "tooltip");
    popper.append(tip);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "l", metaKey: true }),
    );
    expect(run).toHaveBeenCalledWith("box");
  });

  it("hears F6 inside the terminal before the shell takes it", () => {
    const run = vi.fn().mockReturnValue(true);
    renderHook(() => useThreadKeys(run));
    const drawer = document.createElement("div");
    drawer.setAttribute("data-terminal-thread", "t1");
    const shell = document.createElement("textarea");
    // The shell eats the key, as xterm does.
    shell.addEventListener("keydown", (event) => event.stopPropagation());
    drawer.append(shell);
    document.body.append(drawer);
    const press = new KeyboardEvent("keydown", {
      key: "F6",
      bubbles: true,
      cancelable: true,
    });
    shell.dispatchEvent(press);
    expect(run).toHaveBeenCalledWith("region-next");
    expect(press.defaultPrevented).toBe(true);
    run.mockClear();
    shell.dispatchEvent(
      new KeyboardEvent("keydown", { key: "e", bubbles: true }),
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("ignores single keys typed in a field", () => {
    const run = vi.fn().mockReturnValue(true);
    renderHook(() => useThreadKeys(run));
    const field = document.createElement("textarea");
    document.body.append(field);
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "e", bubbles: true }),
    );
    expect(run).not.toHaveBeenCalled();
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true }),
    );
    expect(run).toHaveBeenCalledWith("new");
  });
});

describe("focus helpers", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("puts the cursor at the end of the reply box, skipping a disabled one", () => {
    expect(focusReplyBox()).toBe(false);
    const off = document.createElement("textarea");
    off.setAttribute("data-reply-box", "");
    off.disabled = true;
    document.body.append(off);
    expect(focusReplyBox()).toBe(false);
    const box = document.createElement("textarea");
    box.setAttribute("data-reply-box", "");
    box.value = "half written";
    document.body.append(box);
    expect(focusReplyBox()).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe("half written".length);
  });

  it("selects the thread search", () => {
    expect(focusThreadSearch()).toBe(false);
    const search = document.createElement("input");
    search.setAttribute("aria-label", "Search threads");
    document.body.append(search);
    expect(focusThreadSearch()).toBe(true);
    expect(document.activeElement).toBe(search);
  });
});
