import { afterEach, describe, expect, it, vi } from "vitest";

import { CHAT_SCROLL_INTENT } from "./follow";
import {
  chatScrollOf,
  focusRegion,
  regionOf,
  type ScrollPress,
  scrollChat,
} from "./page-regions";

function press(key: string, extra: Partial<ScrollPress> = {}): ScrollPress {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...extra,
  };
}

/** jsdom draws nothing: give an element a size so it counts as shown. */
function drawn<T extends HTMLElement>(el: T): T {
  el.getBoundingClientRect = () =>
    ({ width: 100, height: 20, x: 0, y: 0 }) as DOMRect;
  return el;
}

/** The page's four places, as the real columns draw them. */
function page(): Record<string, HTMLElement> {
  document.body.innerHTML = `
    <section aria-label="Threads"><div data-thread-list><button tabindex="0" id="row">Row</button></div></section>
    <div data-find-scroller tabindex="-1" id="chat"></div>
    <form><textarea data-reply-box id="box"></textarea></form>
    <div data-side-panel><button role="tab" aria-selected="true" id="tab">Memory</button></div>`;
  const by = (id: string): HTMLElement =>
    drawn(document.getElementById(id) as HTMLElement);
  return { row: by("row"), chat: by("chat"), box: by("box"), tab: by("tab") };
}

describe("chatScrollOf", () => {
  it("pages the chat with PageUp and PageDown", () => {
    expect(chatScrollOf(press("PageUp"), "")).toBe("page-up");
    expect(chatScrollOf(press("PageDown"), "some words")).toBe("page-down");
  });

  it("Cmd+Up and Cmd+Down go to the chat's ends while the words are one line", () => {
    expect(chatScrollOf(press("ArrowUp", { metaKey: true }), "hi")).toBe("top");
    expect(chatScrollOf(press("ArrowDown", { ctrlKey: true }), "")).toBe(
      "foot",
    );
    // Two lines: the key moves the cursor, as in any field.
    expect(
      chatScrollOf(press("ArrowUp", { metaKey: true }), "one\ntwo"),
    ).toBeNull();
  });

  it("leaves plain arrows, Shift and Alt to the box", () => {
    expect(chatScrollOf(press("ArrowUp"), "")).toBeNull();
    expect(chatScrollOf(press("PageUp", { shiftKey: true }), "")).toBeNull();
    expect(
      chatScrollOf(press("ArrowDown", { metaKey: true, altKey: true }), ""),
    ).toBeNull();
  });
});

describe("scrollChat", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("tells the chat the person scrolled, then moves it", () => {
    const chat = document.createElement("div");
    chat.setAttribute("data-find-scroller", "");
    Object.defineProperty(chat, "clientHeight", { value: 400 });
    Object.defineProperty(chat, "scrollHeight", { value: 5000 });
    chat.scrollTop = 2000;
    document.body.append(chat);
    const heard = vi.fn(() => chat.scrollTop);
    chat.addEventListener(CHAT_SCROLL_INTENT, heard);

    expect(scrollChat("page-up")).toBe(true);
    // Heard before the move, so the scroll counts as the person's.
    expect(heard).toHaveReturnedWith(2000);
    expect(chat.scrollTop).toBe(2000 - 340);
    scrollChat("top");
    expect(chat.scrollTop).toBe(0);
  });

  it("answers false with no chat open", () => {
    expect(scrollChat("page-down")).toBe(false);
  });
});

describe("focusRegion", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("F6 goes list, chat, box, side panel and round; Shift+F6 back", () => {
    const { row, chat, box, tab } = page();
    row.focus();
    expect(regionOf(document.activeElement)).toBe("list");
    focusRegion(1);
    expect(document.activeElement).toBe(chat);
    focusRegion(1);
    expect(document.activeElement).toBe(box);
    focusRegion(1);
    expect(document.activeElement).toBe(tab);
    focusRegion(1);
    expect(document.activeElement).toBe(row);
    focusRegion(-1);
    expect(document.activeElement).toBe(tab);
  });

  it("skips a place that is not drawn, and starts at the list from outside", () => {
    const { row, box, tab } = page();
    const chat = document.getElementById("chat") as HTMLElement;
    chat.getBoundingClientRect = () => ({ width: 0, height: 0 }) as DOMRect;
    tab.remove();
    (document.activeElement as HTMLElement | null)?.blur();
    focusRegion(1);
    expect(document.activeElement).toBe(row);
    focusRegion(1);
    expect(document.activeElement).toBe(box);
    focusRegion(1);
    expect(document.activeElement).toBe(row);
  });
});
