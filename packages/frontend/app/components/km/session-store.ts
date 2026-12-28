/**
 * What this window decided: which findings were applied, and the last one, so
 * ⌘Z can take it back. The server is the record (History); this only keeps the
 * queue honest between refetches, so an applied card stays struck through
 * instead of coming back as open.
 */
import { toast } from "sonner";
import { create } from "zustand";

import { extractErrorMessage } from "@/lib/api/api-error";
import api from "@/lib/api/axios";
import { toastError } from "@/lib/api/error-toast";
import type {
  Finding,
  FindingStatus,
  UndoResponse,
} from "@/lib/api/knowledge-contract";
import { KM_NAMES } from "@/lib/constants/km-names";
import { shortcut } from "@/lib/platform-words";
import { queryClient } from "@/lib/utils";

import { kmKeys } from "./api";
import { harborBridge } from "./bridge";
import { asSentence } from "./model";

export interface Applied {
  findingId: string;
  historyId: string | null;
  label: string;
  /** The Harbor app wrote files for it, so taking it back needs the app. */
  wroteFiles: boolean;
}

interface DecisionsState {
  done: ReadonlySet<string>;
  /** Each decision made in this window, by finding, in the order made. */
  applied: ReadonlyMap<string, Applied>;
  last: Applied | null;
  markDone: (applied: Applied) => void;
  reopen: (findingId: string) => void;
}

/** One toast for decisions and their undo: each replaces the last, so they never stack. */
export const DECISION_TOAST = "km-decision";

/**
 * Where that toast shows: top right, over the empty end of the page bar,
 * never on the card, the fix moment or the all-clear below it.
 */
export const DECISION_TOAST_SPOT = {
  id: DECISION_TOAST,
  position: "top-right",
} as const;

export const useDecisions = create<DecisionsState>((set) => ({
  done: new Set<string>(),
  applied: new Map<string, Applied>(),
  last: null,
  markDone: (applied) =>
    set((state) => ({
      done: new Set([...state.done, applied.findingId]),
      applied: new Map([...state.applied, [applied.findingId, applied]]),
      last: applied,
    })),
  reopen: (findingId) =>
    set((state) => {
      const done = new Set(state.done);
      done.delete(findingId);
      const applied = new Map(state.applied);
      applied.delete(findingId);
      return {
        done,
        applied,
        last: state.last?.findingId === findingId ? null : state.last,
      };
    }),
}));

/** A finding's status as this window sees it. */
export function statusOf(
  finding: Finding,
  done: ReadonlySet<string>,
): FindingStatus {
  return done.has(finding.id) ? "done" : finding.status;
}

/** Undos asked for and not yet answered, so a second click or ⌘Z asks nothing. */
const undoing = new Set<string>();

/**
 * Entries whose files the Harbor app already put back while the server has
 * not yet recorded the undo. A retry goes straight to the server: the app
 * would refuse a second undo of the same files.
 */
const filesBack = new Set<string>();

/**
 * Take back a change Harbor made. When it wrote on this Mac (`wroteFiles`,
 * from the entry's `changes`: see `entryWroteFiles`), the Harbor app puts the
 * files back first, after showing the diff, and only on its yes is the server
 * asked (`POST /history/:id/undo`) to take back its own side and record it.
 * So the app saying no, being closed or failing leaves both sides as they
 * were, and History never says "undone" over files that still hold the
 * change. A second call for the same entry while one runs returns false and
 * asks nothing.
 */
export async function undoHistory(
  historyId: string,
  wroteFiles: boolean,
): Promise<boolean> {
  if (undoing.has(historyId)) return false;
  undoing.add(historyId);
  try {
    return await undoInOrder(historyId, wroteFiles);
  } finally {
    undoing.delete(historyId);
  }
}

async function undoInOrder(
  historyId: string,
  wroteFiles: boolean,
): Promise<boolean> {
  const appFirst = wroteFiles && !filesBack.has(historyId);
  if (appFirst) {
    if (!(await putFilesBack(historyId))) return false;
    filesBack.add(historyId);
  }
  try {
    await api.post<UndoResponse>(
      `/knowledge/history/${encodeURIComponent(historyId)}/undo`,
    );
    filesBack.delete(historyId);
    void queryClient.invalidateQueries({ queryKey: kmKeys.all });
    return true;
  } catch (error) {
    const why = asSentence(extractErrorMessage(error, "Harbor did not answer"));
    if (wroteFiles) {
      toastError(
        `The files are back, but ${KM_NAMES.history} was not updated`,
        `The Harbor app put the files back, but Harbor could not record the undo. ${why} Press Undo in ${KM_NAMES.history} again to finish; the files will not be touched again.`,
      );
    } else {
      toastError(
        "Could not undo that change",
        `${why} Nothing was changed; try again from ${KM_NAMES.history}.`,
      );
    }
    return false;
  }
}

/** The Harbor app's half of an undo; false, with a toast saying why, when it did not happen. */
async function putFilesBack(historyId: string): Promise<boolean> {
  const bridge = harborBridge();
  if (!bridge) {
    toastError(
      "Undo runs in the Harbor app",
      `Putting files back needs the Harbor app. Open it, then take it back from ${KM_NAMES.history}.`,
    );
    return false;
  }
  try {
    if ((await bridge.undo(historyId)).ok) return true;
  } catch (error) {
    console.error("[km] undo in the Harbor app failed:", error);
  }
  toastError(
    "Nothing was undone",
    `The Harbor app did not put the files back, so the change is still in place. If you said no there, that is all; otherwise check the files were not edited since, then try again from ${KM_NAMES.history}.`,
  );
  return false;
}

/** ⌘Z: take back the last decision made in this window. */
export async function undoLastDecision(): Promise<void> {
  const { last } = useDecisions.getState();
  if (!last) {
    toast("Nothing to undo yet", {
      description: `Choices you make here can be taken back with ${shortcut("Z")}.`,
    });
    return;
  }
  await undoDecision(last);
}

/** Takes back one decision made in this window, such as a done row's Undo. */
export async function undoDecision(applied: Applied): Promise<void> {
  const { reopen } = useDecisions.getState();
  if (!applied.historyId) {
    reopen(applied.findingId);
    return;
  }
  if (await undoHistory(applied.historyId, applied.wroteFiles)) {
    reopen(applied.findingId);
    toast.success(`Undone: ${applied.label}`, { ...DECISION_TOAST_SPOT });
  }
}
