import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openComposerPicker } from "./composer-pickers";

/** A box with a picker button that says when it is open, as Radix's does. */
function box(folded = false): {
  form: HTMLFormElement;
  words: HTMLTextAreaElement;
  trigger: HTMLButtonElement;
} {
  const form = document.createElement("form");
  const words = document.createElement("textarea");
  words.setAttribute("data-reply-box", "");
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.setAttribute("aria-expanded", "false");
  trigger.addEventListener("click", () =>
    trigger.setAttribute(
      "aria-expanded",
      String(trigger.getAttribute("aria-expanded") !== "true"),
    ),
  );
  if (folded) trigger.setAttribute("data-toolbar-more", "effort mode");
  else trigger.setAttribute("data-composer-picker", "mode");
  form.append(words, trigger);
  document.body.append(form);
  return { form, words, trigger };
}

describe("openComposerPicker", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "setTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("opens the picker after the key, and the cursor goes back to the box when it closes", async () => {
    const { words, trigger } = box();
    words.focus();
    expect(openComposerPicker("mode")).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    vi.advanceTimersToNextFrame();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await Promise.resolve();
    // Closed, focus on the trigger as Radix leaves it.
    trigger.focus();
    trigger.click();
    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    expect(document.activeElement).toBe(words);
  });

  it('opens the row\'s "..." menu when the picker is folded into it', () => {
    const { trigger } = box(true);
    expect(openComposerPicker("effort")).toBe(true);
    vi.advanceTimersToNextFrame();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("answers false when the box has no such picker", () => {
    box();
    expect(openComposerPicker("effort")).toBe(false);
    document.body.replaceChildren();
    expect(openComposerPicker("model")).toBe(false);
  });
});
