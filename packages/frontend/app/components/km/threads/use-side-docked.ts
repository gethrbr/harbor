/**
 * Whether a wide window shows the Threads page's docked side column. It is
 * shown unless the person hid it, and the choice is kept across restarts, as
 * the column's width is (column-resize.tsx).
 */
import { useCallback, useState } from "react";

export const SIDE_DOCKED_KEY = "harbor.threads.side";

function readDocked(): boolean {
  try {
    return window.localStorage.getItem(SIDE_DOCKED_KEY) !== "hidden";
  } catch {
    return true;
  }
}

function writeDocked(docked: boolean): void {
  try {
    if (docked) window.localStorage.removeItem(SIDE_DOCKED_KEY);
    else window.localStorage.setItem(SIDE_DOCKED_KEY, "hidden");
  } catch {
    // Storage can be off; the choice then lasts until the window closes.
  }
}

/** The docked state and a toggle that keeps the new choice. */
export function useSideDocked(): readonly [boolean, () => void] {
  const [docked, setDocked] = useState(readDocked);
  const toggle = useCallback((): void => {
    setDocked((dockedNow) => {
      writeDocked(!dockedNow);
      return !dockedNow;
    });
  }, []);
  return [docked, toggle] as const;
}
