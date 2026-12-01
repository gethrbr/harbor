import { useEffect, useRef } from "react";

import { useParams } from "react-router";

import {
  KEY_PREFIX_TIMEOUT_MS,
  beginKeyPrefix,
  cancelKeyPrefix,
  consumeKeyPrefix,
  isOverlayOpen,
  isPlainKeyContext,
} from "@/lib/keyboard";
import { useCommandStore } from "@/stores/command";

/**
 * Global keyboard shortcuts registry.
 *
 * To add a new shortcut:
 *  1. Add a case in the `down` handler below.
 *  2. Wire any required store action / navigate call.
 *
 * Convention:
 *  - Modifier shortcuts (Cmd/Ctrl+key) go in the top section.
 *  - Single-letter shortcuts guard against input/editable targets.
 *
 * `G` then a letter is Linear's go-to prefix, and the only two-key sequence
 * in the app. The letters are the edition's (`shortcuts.goTo` on its plug);
 * the core maps none. The prefix still arms and still swallows its second
 * key: that stops `G` `C` falling through to a single-letter shortcut.
 */
export function useGlobalShortcuts() {
  const { openShortcuts } = useCommandStore();
  const { spaceId } = useParams<{ spaceId?: string }>();
  const prefixTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const disarmPrefix = (): void => {
      if (prefixTimerRef.current) clearTimeout(prefixTimerRef.current);
      prefixTimerRef.current = null;
      cancelKeyPrefix();
    };

    const down = (e: KeyboardEvent) => {
      // ── Guard: skip single-letter shortcuts when user is typing ─────────
      // Shared with `use-issue-shortcuts.ts` - see `lib/keyboard.ts`.
      if (!isPlainKeyContext(e)) return;

      // ── `G` then a destination ──────────────────────────────────────────
      // Claimed before everything else: the second key is consumed whether
      // or not it maps anywhere, so `G` `Z` cancels quietly instead of
      // falling through to whatever `Z` would otherwise do.
      if (consumeKeyPrefix()) {
        if (prefixTimerRef.current) clearTimeout(prefixTimerRef.current);
        prefixTimerRef.current = null;
        e.preventDefault();
        return;
      }

      if ((e.key === "g" || e.key === "G") && !isOverlayOpen()) {
        e.preventDefault();
        beginKeyPrefix();
        if (prefixTimerRef.current) clearTimeout(prefixTimerRef.current);
        prefixTimerRef.current = setTimeout(
          disarmPrefix,
          KEY_PREFIX_TIMEOUT_MS,
        );
        return;
      }

      // ── Single-letter shortcuts ─────────────────────────────────────────
      switch (e.key) {
        case "?":
          e.preventDefault();
          openShortcuts();
          break;
      }
    };

    document.addEventListener("keydown", down);
    return () => {
      document.removeEventListener("keydown", down);
      disarmPrefix();
    };
  }, [openShortcuts, spaceId]);
}
