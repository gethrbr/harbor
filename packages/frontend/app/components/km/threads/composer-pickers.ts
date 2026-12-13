/**
 * Opens one of the box's pickers (model, effort, what the agent may do) by
 * its key or its slash command. Each picker's button carries
 * `data-composer-picker`; on a narrow window it may be folded into the row's
 * "..." menu, so that opens first and then the picker inside it.
 *
 * Opened from the box, the cursor goes back to the box when the picker
 * closes, picked or not, so you keep typing where you were (Cursor's way).
 */
export type ComposerPicker = "model" | "effort" | "mode";

/** After this key or press is over, so it does not close the picker again. */
const nextFrame = (run: () => void): void => {
  window.requestAnimationFrame(run);
};

/** Puts the cursor back in `box` once `trigger` says its picker closed. */
function returnToBoxOnClose(trigger: HTMLElement, box: HTMLElement): void {
  let opened = false;
  const watch = new MutationObserver(() => {
    const expanded = trigger.getAttribute("aria-expanded") === "true";
    if (expanded) {
      opened = true;
      return;
    }
    if (!opened) return;
    watch.disconnect();
    // Radix gives focus back to the trigger as it closes; take it after.
    nextFrame(() => {
      if (box.isConnected && !(box as HTMLTextAreaElement).disabled) {
        box.focus();
      }
    });
  });
  watch.observe(trigger, {
    attributes: true,
    attributeFilter: ["aria-expanded"],
  });
  // Never left watching a picker that did not open.
  window.setTimeout(() => {
    if (!opened) watch.disconnect();
  }, 1000);
}

/**
 * Opens `picker` in `root` (the box's form; the page's box when left out).
 * Returns false when the box has no such picker (an agent without effort
 * levels, the model on the New chat page before a folder is picked).
 */
export function openComposerPicker(
  picker: ComposerPicker,
  root: ParentNode | null = document
    .querySelector("textarea[data-reply-box]")
    ?.closest("form") ?? null,
): boolean {
  if (!root) return false;
  const selector = `[data-composer-picker="${picker}"]`;
  const trigger = root.querySelector<HTMLElement>(selector);
  const box = root.querySelector<HTMLElement>("textarea[data-reply-box]");
  const from = document.activeElement;
  const fromBox = box !== null && from === box;
  if (trigger) {
    if (trigger.matches(":disabled")) return false;
    if (fromBox) returnToBoxOnClose(trigger, box);
    nextFrame(() => trigger.click());
    return true;
  }
  // Folded into "..." on a narrow window: open that, then the picker in it.
  const more = root.querySelector<HTMLElement>(
    `[data-toolbar-more~="${picker}"]`,
  );
  if (!more) return false;
  if (fromBox) returnToBoxOnClose(more, box);
  nextFrame(() => {
    more.click();
    nextFrame(() =>
      document
        .querySelector<HTMLElement>(`[data-toolbar-folded] ${selector}`)
        ?.click(),
    );
  });
  return true;
}
