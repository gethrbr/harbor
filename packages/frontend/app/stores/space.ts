import { create } from "zustand";

import type { Space } from "../lib/types/interfaces";

// Nothing writes to this store: `space` stays `null` for the whole session,
// and its readers handle `null`. Do not add readers.

interface SpaceState {
  space: Space | null;
  setSpace: (space: Space | null) => void;
  reset: () => void;
}

const initialState = {
  space: null,
};

export const useSpaceStore = create<SpaceState>((set) => ({
  ...initialState,
  setSpace: (space: Space | null) => set({ space }),
  reset: () => set(initialState),
}));
