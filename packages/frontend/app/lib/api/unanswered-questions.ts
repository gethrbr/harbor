/**
 * What the agents asked and nobody had written down.
 *
 * These are search words, not questions: the raw text an agent asked is never
 * stored, only `defaultTokenize` output (lowercased, stopword-filtered), so the
 * surface must not dress a row up as a sentence.
 *
 * `emptyRecalls` is not the row count and must be shown next to it: a few
 * groups above the floor mean little without the total of empty recalls.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface UnansweredGroup {
  /** Stable identity: the folded words, alphabetical. Use as a React key. */
  key: string;
  /** The commonest search this group ran, in the order it was asked. */
  terms: string[];
  asks: number;
  sessions: number;
  lastAskedAt: string;
}

export interface UnansweredQuestions {
  groups: UnansweredGroup[];
  /**
   * Every recall in the window that tried and found nothing, BEFORE the floors.
   * Suppressed turns are not in here: harbor declined those on purpose and they
   * are not a gap in the brain.
   */
  emptyRecalls: number;
  /** The row cap bit, so every count above is a floor. Say so if true. */
  truncated: boolean;
  /**
   * How many groups cleared the floors before the server's own cap.
   *
   * Different from `truncated`, which is about the COUNTS being floors. This
   * is about the LIST stopping. A reader told "41 empty searches" and handed a
   * list silently cut at 20 has been given a number and a shorter answer.
   */
  groupsFound: number;
  windowDays: number;
  /** What a group had to clear to be listed, so a quiet list can explain itself. */
  floors: { asks: number; sessions: number; terms: number };
}

/**
 * One row, or `null` when it is not one.
 *
 * Checks every field the section touches, not just the array: a deploy skew
 * or older backend can send a row that passes the array check and then throws
 * on `group.terms.join(" ")` inside `/review`. A row that cannot be rendered
 * is dropped here, costing one row instead of the page.
 *
 * `lastAskedAt` is checked loosely on purpose: nothing renders it, so a missing
 * one is not worth discarding a real row over.
 */
function normalizeGroup(raw: unknown): UnansweredGroup | null {
  const group = (raw ?? {}) as Partial<UnansweredGroup>;
  if (typeof group.key !== "string" || group.key === "") return null;
  if (!Array.isArray(group.terms)) return null;
  if (!group.terms.every((term) => typeof term === "string")) return null;
  if (typeof group.asks !== "number") return null;
  if (typeof group.sessions !== "number") return null;
  return {
    key: group.key,
    terms: group.terms,
    asks: group.asks,
    sessions: group.sessions,
    lastAskedAt: typeof group.lastAskedAt === "string" ? group.lastAskedAt : "",
  };
}

/**
 * A cast here is a lie that takes the whole page down. This section
 * renders inside `/review`, beside the proposal queue, so an `as
 * UnansweredQuestions` over a payload that is not one turns a missing section
 * into a blank page for work that has nothing to do with it - a deploy skew, an
 * error envelope or a proxy's HTML 502 is enough. The parse is cheap and the
 * failure mode it removes is not.
 *
 * Anything unreadable degrades to *no groups*, which the section renders as
 * nothing at all.
 */
function normalize(raw: unknown): UnansweredQuestions {
  const value = (raw ?? {}) as Partial<UnansweredQuestions>;
  const groups = Array.isArray(value.groups)
    ? value.groups
        .map(normalizeGroup)
        .filter((group): group is UnansweredGroup => group !== null)
    : [];
  return {
    groups,
    emptyRecalls:
      typeof value.emptyRecalls === "number" ? value.emptyRecalls : 0,
    truncated: value.truncated === true,
    // Falls back to the count of rows we KEPT, which makes "the list stops"
    // unclaimable rather than claimed from a payload that did not say it.
    groupsFound:
      typeof value.groupsFound === "number" ? value.groupsFound : groups.length,
    windowDays: typeof value.windowDays === "number" ? value.windowDays : 30,
    floors: {
      asks: typeof value.floors?.asks === "number" ? value.floors.asks : 3,
      sessions:
        typeof value.floors?.sessions === "number" ? value.floors.sessions : 2,
      terms: typeof value.floors?.terms === "number" ? value.floors.terms : 3,
    },
  };
}

export function useUnansweredQuestions() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["unanswered-questions", workspaceId],
    queryFn: async (): Promise<UnansweredQuestions> => {
      const { data } = await api.get(
        `/workspaces/${workspaceId}/context/unanswered`,
      );
      return normalize(data?.data);
    },
    enabled: Boolean(workspaceId),
    // A 30-day rollup over the served window is not a live number, and the
    // read behind it is the heaviest on this page. Without this, react-query's
    // default refetches it on every mount and every window focus.
    staleTime: 5 * 60 * 1000,
  });
}

const dismissalsPath = (workspaceId: string): string =>
  `/workspaces/${workspaceId}/context/unanswered/dismissals`;

/**
 * How long the toast's Undo stays reachable: the app's undo window, the same
 * 10 s the inbox, archive and Review toasts use. The Toaster's 4 s default is
 * for toasts with nothing to press, and an Undo gone before the hand reaches
 * it is the same as no Undo.
 */
const UNDO_WINDOW_MS = 10_000;

/**
 * Dismiss a gap for the whole workspace, with an Undo in the toast.
 *
 * The row leaves the cached list at once, not after a refetch. The read
 * behind this list is the heaviest on the page (the `staleTime` note above), so
 * refetching it to drop one row would cost a 30-day scan per click. Only Undo
 * refetches, and Undo is rare.
 *
 * Undo calls the API directly rather than through a second mutation hook:
 * the toast outlives the popover, and a hook's `mutate` after its component
 * unmounted is not something to lean on.
 */
export function useDismissUnansweredQuestion() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const queryKey = ["unanswered-questions", workspaceId];

  const undo = async (key: string): Promise<void> => {
    try {
      await api.delete(dismissalsPath(workspaceId), { params: { key } });
      await queryClient.invalidateQueries({ queryKey });
    } catch (error) {
      toastApiError(
        "Couldn't bring the suggestion back",
        error,
        "restore unanswered question",
      );
    }
  };

  return useMutation({
    mutationFn: async (group: UnansweredGroup): Promise<void> => {
      await api.post(dismissalsPath(workspaceId), { key: group.key });
    },
    onMutate: async (group) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<UnansweredQuestions>(queryKey);
      if (previous) {
        queryClient.setQueryData<UnansweredQuestions>(queryKey, {
          ...previous,
          groups: previous.groups.filter((g) => g.key !== group.key),
          groupsFound: Math.max(0, previous.groupsFound - 1),
        });
      }
      return { previous };
    },
    onError: (error, _group, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
      toastApiError(
        "Couldn't dismiss the suggestion",
        error,
        "dismiss unanswered question",
      );
    },
    onSuccess: (_data, group) => {
      toast("Not suggested again", {
        duration: UNDO_WINDOW_MS,
        action: { label: "Undo", onClick: () => void undo(group.key) },
      });
    },
  });
}
