/**
 * Puts words on the clipboard. The browser's clipboard first; where it is
 * refused (an app from before the clipboard permission, or a page without
 * focus) the old way, through a hidden field and the Copy command, which needs
 * no permission. Rejects only when both fail, as `writeText` does.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (error) {
    if (copyThroughField(text)) return;
    throw error instanceof Error ? error : new Error("Copy failed.");
  }
}

function copyThroughField(text: string): boolean {
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  field.style.pointerEvents = "none";
  const before = document.activeElement;
  document.body.append(field);
  field.select();
  let done = false;
  try {
    done = document.execCommand("copy");
  } catch {
    done = false;
  }
  field.remove();
  if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  return done;
}
