/**
 * The app's one search: ⌘K, or the sidebar's Search row, opens the command
 * palette on every page. It lives in the app shell, beside the sidebar, so
 * Guardrails and Settings get it too, and no page takes the key for its own
 * box: a first-time user pressed both and saw nothing happen (fresh-eyes F6,
 * 2026-12-07). A page's own search box answers `/`.
 */
import { useEffect, useState } from "react";

import { CommandPalette } from "./command-palette";
import { OPEN_SEARCH_EVENT } from "./open-search";

export function SearchPalette(): React.ReactElement {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setOpen((was) => !was);
    };
    const search = (): void => setOpen(true);
    document.addEventListener("keydown", down);
    window.addEventListener(OPEN_SEARCH_EVENT, search);
    return () => {
      document.removeEventListener("keydown", down);
      window.removeEventListener(OPEN_SEARCH_EVENT, search);
    };
  }, []);

  return <CommandPalette open={open} onOpenChange={setOpen} />;
}
