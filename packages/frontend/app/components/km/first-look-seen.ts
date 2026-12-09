/**
 * Whether this person has seen First look. Once they have, it leaves the
 * sidebar; Home keeps a link back to it. Remembered on this Mac only.
 */
import { create } from "zustand";

const STORAGE_KEY = "harbor.km.first-look-seen";

function readSeen(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    // Storage can be off; First look then stays in the sidebar, which is harmless.
    return false;
  }
}

interface FirstLookSeenState {
  seen: boolean;
  markSeen: () => void;
}

export const useFirstLookSeen = create<FirstLookSeenState>((set) => ({
  seen: readSeen(),
  markSeen: () => {
    try {
      window.localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      // Not remembered across launches; it still leaves the sidebar for now.
    }
    set({ seen: true });
  },
}));
