/**
 * Shared guards for global single-key shortcuts.
 *
 * Shared by `use-global-shortcuts.ts` and the Inbox's own layer
 * (`use-inbox-shortcuts.ts`), so both apply exactly the same rule rather
 * than growing a second, subtly different copy of it.
 */

/** True while the user is typing into an input, textarea, select or editor. */
export const isTypingTarget = (event: KeyboardEvent): boolean => {
  const target = event.target as HTMLElement | null;
  if (!target) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
};

/**
 * Cmd/Ctrl/Alt. Shift is deliberately excluded - `?` and `⇧D` are plain
 * single-key shortcuts that happen to need it.
 */
export const hasCommandModifier = (event: KeyboardEvent): boolean =>
  event.metaKey || event.ctrlKey || event.altKey;

/** The guard every single-letter shortcut shares. */
export const isPlainKeyContext = (event: KeyboardEvent): boolean =>
  !isTypingTarget(event) && !hasCommandModifier(event);

/**
 * True while a modal dialog or a picker popover is on screen. Page keys
 * must not move focus behind an open drawer or steal `J`/`K` from a
 * Command list. A peek (`data-peek`, the rule Sheet in Knowledge) does not
 * count: it shows the list's current row, so `J`/`K` keep moving through it.
 */
export const isOverlayOpen = (): boolean => {
  if (typeof document === "undefined") return false;
  if (
    document.querySelector(
      '[role="dialog"][data-state="open"]:not([data-peek]), [role="alertdialog"][data-state="open"]',
    )
  ) {
    return true;
  }
  // A tooltip is not an overlay: Radix shows one on keyboard focus, and
  // counting it held every page key while a button with a tooltip had focus.
  return [
    ...document.querySelectorAll("[data-radix-popper-content-wrapper]"),
  ].some((wrapper) => !wrapper.querySelector('[role="tooltip"]'));
};

/**
 * `G`-prefix state for two-key sequences (`G` `I` → Inbox).
 *
 * Module state rather than a ref, because two document-level keydown
 * handlers are live on the Inbox: `use-global-shortcuts` owns the prefix,
 * `use-inbox-shortcuts` owns the single letters, and a destination's second
 * key can also be an Inbox letter. Neither handler can rely on which one the
 * browser calls first, so the second key has to be visibly "already consumed"
 * to both.
 */
let keyPrefixPending = false;

/** Arm the prefix. The owner is responsible for its own expiry timer. */
export const beginKeyPrefix = (): void => {
  keyPrefixPending = true;
};

export const cancelKeyPrefix = (): void => {
  keyPrefixPending = false;
};

/**
 * Claim the second key of a sequence. Returns whether a prefix was armed.
 *
 * The flag stays raised until the current event has finished dispatching -
 * `setTimeout`, not `queueMicrotask`, because a microtask checkpoint runs
 * *between* listeners on the same target and would let the Inbox layer act
 * on the same keystroke.
 */
export const consumeKeyPrefix = (): boolean => {
  if (!keyPrefixPending) return false;
  setTimeout(cancelKeyPrefix, 0);
  return true;
};

/** How long `G` waits for its second key before giving up. */
export const KEY_PREFIX_TIMEOUT_MS = 1500;
