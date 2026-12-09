/**
 * Getting Started - the first-run checklist's one read, and its latch.
 *
 * One endpoint, because the checklist reads signals no frontend query mounts.
 * A step is done when the state proves it. State can go backwards (a revoked
 * token), so `completedAt` latches the surface, not any step.
 *
 * Only finishing or a dismissal latches it, per workspace
 * (`completedIn`, `dismissedIn`).
 */
import { useCallback, useEffect, useMemo, useRef } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { updateUserPreferences } from "./user";
import { useUserStore } from "../../stores/user";
import { useWorkspaceStore } from "../../stores/workspaces";
import type { GettingStartedPreference, User } from "../types/interfaces";

/**
 * Shared with `services/getting-started.service.ts`; neither re-types the other.
 *
 * `connect_agent` is gone: it is `install_cli` and
 * `first_session` now. Nothing stored it, and a step this list does not name
 * is dropped by `visibleGettingStartedSteps`, so an old id is harmless.
 */
const CORE_STEP_IDS = [
  "set_up_spaces",
  "install_cli",
  "first_session",
  "first_learning",
  "bind_repo",
  "write_rule",
  "approve_learning",
] as const;

export type CoreGettingStartedStepId = (typeof CORE_STEP_IDS)[number];
export type GettingStartedStepId = CoreGettingStartedStepId;
export function isGettingStartedStepId(
  id: string | null,
): id is GettingStartedStepId {
  return id !== null && CORE_STEP_IDS.some((coreId) => coreId === id);
}

/**
 * `working` is *Get Harbor working*, the four steps that are counted.
 * `further` is *Go further*, listed and never counted, so it never nags.
 */
export type GettingStartedPart = "working" | "further";

/**
 * `waiting` is the honest third state: the step's PRECONDITION is unmet, not the
 * user's attention. See the service's own note: an unmet precondition is not a zero.
 */
export type GettingStartedStepState = "done" | "todo" | "waiting";

export interface GettingStartedStep {
  id: GettingStartedStepId;
  part: GettingStartedPart;
  state: GettingStartedStepState;
  /** `null` on a `done` step means *no date*, never *epoch*. */
  doneAt: string | null;
}

export interface GettingStartedState {
  steps: GettingStartedStep[];
  /** Part one only: what the sidebar's `n/4` and the latch read. */
  doneCount: number;
  /** Part one only. */
  total: number;
  /** The machine this person signed in on most recently, or `null`. */
  hostname: string | null;
  /** The app this person connected Harbor to through an OAuth sign-in, or `null`. */
  connectedApp: string | null;
}

/**
 * The rows a user can actually see, and the count that goes with them.
 *
 * One definition, so the sidebar and the page agree.
 *
 * The count is part one only. Go further is listed and never counted.
 *
 * A step id this list does not know is dropped, not rendered: an id from a
 * different server version must not reach a row that has no copy for it.
 */
export function visibleGettingStartedSteps(state: GettingStartedState): {
  steps: GettingStartedStep[];
  doneCount: number;
  total: number;
} {
  const steps = state.steps.filter((step) => isGettingStartedStepId(step.id));
  const partOne = steps.filter((step) => step.part === "working");
  return {
    steps,
    doneCount: partOne.filter((step) => step.state === "done").length,
    total: partOne.length,
  };
}

export const gettingStartedPath = (workspaceId: string): string =>
  `/workspaces/${workspaceId}/context/getting-started`;

export const gettingStartedQueryKey = (workspaceId: string) =>
  ["getting-started", workspaceId] as const;

/**
 * Our own preference write, tagged so the checklist does not re-read itself
 * every time it latches or is dismissed. Nothing else in the app uses it.
 */
export const GETTING_STARTED_PREFERENCE_MUTATION_KEY = [
  "getting-started",
  "preference",
] as const;

/**
 * How long a burst of writes is allowed to collect before one re-read.
 *
 * Bulk approve fires one mutation per row (`inbox-batch.ts`), and a checklist
 * that re-reads six existence checks twelve times because you selected twelve
 * rows is a self-inflicted thundering herd. The trailing edge is the correct
 * one: the LAST write is the one whose state we want.
 */
const REFRESH_DEBOUNCE_MS = 300;

/**
 * How often `/start` re-reads while part one is open. Steps two to four come
 * true in the terminal and the agent, not here, so waiting for focus would
 * leave the page stale. For Cursor, which prints no line, the tick is the sign.
 */
export const LIVE_REFRESH_MS = 5_000;

/**
 * The re-read interval for one read: `LIVE_REFRESH_MS` while part one is
 * unfinished on a page that asked for it, otherwise none. A finished part one
 * stops, because Go further is never chased.
 */
export function liveRefreshInterval(
  state: GettingStartedState | undefined,
  live: boolean,
): number | false {
  return live && state && state.doneCount < state.total
    ? LIVE_REFRESH_MS
    : false;
}

export async function fetchGettingStarted(
  workspaceId: string,
): Promise<GettingStartedState> {
  const response = await api.get<{
    success: boolean;
    data: GettingStartedState;
  }>(gettingStartedPath(workspaceId));
  return response.data.data;
}

/**
 * "General is enough for now": this person's answer to the Spaces step.
 *
 * Not a tick. The server records the answer in this person's
 * preferences and the step reads it, the same way a second Space would make
 * it true; nothing on the client marks a row done. The response is the
 * checklist after the write, so the row turns without a second read.
 *
 * Takes the workspace by id because the first-Space screen asks it on
 * `/onboarding`, seconds after the workspace was made and before any store
 * holds it as the active one.
 */
export async function acknowledgeSpaces(
  workspaceId: string,
): Promise<GettingStartedState> {
  const response = await api.post<{
    success: boolean;
    data: GettingStartedState;
  }>(`${gettingStartedPath(workspaceId)}/spaces-acknowledged`);
  return response.data.data;
}

export function useAcknowledgeSpaces() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (): Promise<GettingStartedState> =>
      acknowledgeSpaces(workspaceId),
    onSuccess: (data) => {
      queryClient.setQueryData(gettingStartedQueryKey(workspaceId), data);
    },
    // A failed answer must say so: without this the button stopped spinning
    // and the step stayed open, which reads as a press that did nothing.
    onError: (error) => {
      toastApiError("Couldn't save your answer", error, "acknowledge spaces");
    },
  });
}

export interface GettingStarted {
  /**
   * Whether the surface should be rendered at all - the sidebar row and the
   * page header both ask this and nothing else.
   *
   * True from the first read that shows outstanding work, and it stays true
   * until the user completes or dismisses it, on every route.
   *
   * False while the read is in flight: an appearance delayed by one round
   * trip, never a withdrawal.
   */
  visible: boolean;
  data: GettingStartedState | undefined;
  isLoading: boolean;
  /** Hide the surface for good. Hides; it does not tick anything. */
  dismiss: () => void;
}

export interface UseGettingStartedOptions {
  /**
   * Read the checklist even after the latch.
   *
   * `/start` passes this; the sidebar row must not. The row is a nudge
   * and stops for good once the latch lands. The page is a destination (a
   * URL, a sidebar target, something a user can go back to), and a destination
   * that renders nothing because a preference was written last week is a dead
   * link. `visible` is unaffected either way: forcing the fetch does not
   * un-hide the row.
   */
  force?: boolean;
  /**
   * Read the checklist and act on nothing: no latch write, no telemetry, no
   * write listener. For a page that only points at `/start` (`/home`).
   *
   * The sidebar row is mounted on every route and already does all three,
   * so a second instance doing them again would report each step completion
   * twice and race the row to the same preference write.
   */
  readOnly?: boolean;
  /**
   * Re-read every `LIVE_REFRESH_MS` while part one is unfinished and the tab is
   * in view, so a step ticks as it comes true. `/start` only: the sidebar row
   * is on every route and would poll everywhere.
   */
  live?: boolean;
}

export function useGettingStarted(
  options: UseGettingStartedOptions = {},
): GettingStarted {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const user = useUserStore((s) => s.user);
  const setUser = useUserStore((s) => s.setUser);
  const queryClient = useQueryClient();
  const readOnly = !!options.readOnly;

  // Kept stable: a fresh `{}` on every render would re-run the effect below
  // each time while the user has no preference yet.
  const stored = user?.preferences?.gettingStarted;
  const preference = useMemo<GettingStartedPreference>(
    () => stored ?? {},
    [stored],
  );
  const latched =
    !!preference.completedIn?.[workspaceId] ||
    !!preference.dismissedIn?.[workspaceId];

  const { data, isPending } = useQuery({
    queryKey: gettingStartedQueryKey(workspaceId),
    queryFn: () => fetchGettingStarted(workspaceId),
    enabled: !!workspaceId && (!latched || !!options.force),
    staleTime: 60_000,
    // A cached checklist must not hide a step you just finished, so opening
    // the page always re-reads. The listener below covers frontend writes;
    // this covers steps that flipped server-side (an agent session, a
    // connector webhook).
    refetchOnMount: "always",
    // A hidden tab does not poll: `refetchIntervalInBackground` stays false.
    refetchInterval: (query) =>
      liveRefreshInterval(query.state.data, !!options.live),
  });

  const { mutate: writePreference } = useMutation({
    // Tagged so the mutation-cache listener below can tell OUR write from
    // the app's. Latching the surface cannot tick a step, so re-reading the
    // checklist because we just hid it is a round trip for nothing.
    mutationKey: GETTING_STARTED_PREFERENCE_MUTATION_KEY,
    // Written WHOLE, every workspace's latch included, so the write is right
    // however deep the server merges: a dismissal keeps `firstSeenAt`, and
    // one workspace's latch keeps every other workspace's.
    mutationFn: (next: GettingStartedPreference) =>
      updateUserPreferences({ gettingStarted: { ...preference, ...next } }),
    onSuccess: (updatedUser: User) => {
      setUser(updatedUser);
      queryClient.invalidateQueries({ queryKey: ["user"] });
    },
  });

  /**
   * The checklist listens to the app's writes. Steps are detected, never
   * ticked, so only a write elsewhere (a rule on `/knowledge`, an approval on
   * `/review`, a Space in the fleet table) can move a row.
   *
   * One listener on the mutation cache, not an `invalidateQueries` in every
   * `onSuccess`: the hook reads six unrelated tables, so almost any mutation can
   * flip a row, and new mutations need no knowledge of this page. The cost is
   * one cheap re-read after writes that did not move a row; the query is
   * disabled once the surface latches.
   */
  useEffect(() => {
    if (!workspaceId || readOnly) return;

    let timer: ReturnType<typeof setTimeout> | null = null;

    const unsubscribe = queryClient.getMutationCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      // Our own latch write. It hides the surface; it cannot complete a step.
      if (
        event.mutation.options.mutationKey?.[0] ===
        GETTING_STARTED_PREFERENCE_MUTATION_KEY[0]
      ) {
        return;
      }

      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        queryClient.invalidateQueries({
          queryKey: gettingStartedQueryKey(workspaceId),
        });
      }, REFRESH_DEBOUNCE_MS);
    });

    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [queryClient, workspaceId, readOnly]);

  // One write per decision. Without this, a re-render between the mutation
  // firing and the user object coming back re-fires it, and the second write
  // carries a `preference` captured before the first landed. Held per
  // workspace: a flag would stop a second workspace from ever latching in the
  // same visit.
  const written = useRef<string | null>(null);

  useEffect(() => {
    if (readOnly || !data || latched || written.current === workspaceId) {
      return;
    }

    // Only finishing latches. At 5 of 6 a real step is still undone, and
    // hiding it would decide for the person that it does not matter; dismissing
    // is the person's call.
    const complete = data.doneCount === data.total;

    if (complete) {
      written.current = workspaceId;
      const now = new Date().toISOString();
      writePreference({
        firstSeenAt: preference.firstSeenAt ?? now,
        completedIn: { ...preference.completedIn, [workspaceId]: now },
      });
      return;
    }

    if (!preference.firstSeenAt) {
      written.current = workspaceId;
      writePreference({ firstSeenAt: new Date().toISOString() });
    }
  }, [data, latched, preference, readOnly, workspaceId, writePreference]);

  const dismiss = useCallback(() => {
    written.current = workspaceId;
    const now = new Date().toISOString();
    writePreference({
      firstSeenAt: preference.firstSeenAt ?? now,
      dismissedIn: { ...preference.dismissedIn, [workspaceId]: now },
    });
  }, [
    preference.firstSeenAt,
    preference.dismissedIn,
    workspaceId,
    writePreference,
  ]);

  return {
    visible: !latched && !!data && data.doneCount < data.total,
    data,
    isLoading: !!workspaceId && (!latched || !!options.force) && isPending,
    dismiss,
  };
}
