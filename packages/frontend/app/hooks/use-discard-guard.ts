import { useState } from "react";

import type { DiscardDraftDialogProps } from "@/components/shared/discard-draft-dialog";

export interface DiscardGuard {
  /**
   * Hand to the `Dialog` / `Sheet` in place of the caller's own. Escape, a
   * click on the overlay and the corner X all reach Radix's `onOpenChange` as
   * a close, so this one seam covers the three of them.
   */
  onOpenChange: (open: boolean) => void;
  /** For a Cancel button: closes a clean form, asks about a dirty one. */
  requestClose: () => void;
  /** Spread onto `<DiscardDraftDialog>`. */
  confirmProps: DiscardDraftDialogProps;
}

/**
 * Keeps a form open when a dismissal would throw away what was typed in it,
 * and asks instead.
 *
 * A successful save closes through the caller's own `onOpenChange`, never
 * through this, so saving never asks.
 *
 * `dirty` is the caller's call ("any text field differs from what it opened
 * with"), because only the form knows what it opened with.
 */
export function useDiscardGuard({
  dirty,
  onOpenChange,
}: {
  dirty: boolean;
  onOpenChange: (open: boolean) => void;
}): DiscardGuard {
  const [asking, setAsking] = useState(false);

  const guardedOpenChange = (next: boolean) => {
    if (!next && dirty) {
      setAsking(true);
      return;
    }
    onOpenChange(next);
  };

  return {
    onOpenChange: guardedOpenChange,
    requestClose: () => guardedOpenChange(false),
    confirmProps: {
      open: asking,
      onKeepEditing: () => setAsking(false),
      onDiscard: () => {
        setAsking(false);
        onOpenChange(false);
      },
    },
  };
}
