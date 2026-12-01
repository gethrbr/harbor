import { create } from "zustand";

/**
 * How many /review rows the user has decided whose write is still inside its
 * 10-second undo window. `/review` hides them at once but writes nothing until
 * `UNDO_WINDOW_MS`, so the sidebar badge (which sums server rows in
 * `useContextInboxCount`) subtracts this count. It is a store because the badge
 * renders in the app shell on every route.
 *
 * Keyed by batch: a second gesture commits the first batch and opens its own,
 * and a bare number would let the first batch's settle callback zero out the
 * second batch's window.
 */
interface TriageDeferredState {
  /** `toastId → number of rows that batch decides.` */
  readonly batches: Readonly<Record<string, number>>;
  /** A batch has been decided and is waiting out its undo window. */
  defer: (batchId: string, itemCount: number) => void;
  /** The batch was written or undone. */
  settle: (batchId: string) => void;
}

export const useTriageDeferredStore = create<TriageDeferredState>((set) => ({
  batches: {},
  defer: (batchId, itemCount) =>
    set((state) => ({ batches: { ...state.batches, [batchId]: itemCount } })),
  settle: (batchId) =>
    set((state) => {
      if (!(batchId in state.batches)) return state;
      const next = { ...state.batches };
      delete next[batchId];
      return { batches: next };
    }),
}));

/** Items decided and not yet written, across every open window. */
export function useDeferredTriageCount(): number {
  return useTriageDeferredStore((state) =>
    Object.values(state.batches).reduce((sum, count) => sum + count, 0),
  );
}
