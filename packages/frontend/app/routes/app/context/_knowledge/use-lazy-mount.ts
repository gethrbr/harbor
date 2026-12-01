// Don't pay for an overlay nobody opened.
//
// The knowledge page holds several overlays (detail drawers, the
// add-knowledge and add-always-on dialogs). Rendered unconditionally with
// `open={false}`, every one of them still runs its hooks on every render, and
// a hook with no `enabled` guard costs a fetch just by being mounted.
//
// Once opened, it stays mounted. Unmounting on close would throw away the
// exit animation and any half-typed state behind a mis-click, which is a worse
// trade than one component's worth of hooks.

import { useEffect, useState } from "react";

export function useLazyMount(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  return mounted;
}
