import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import api from "./axios";
import { toastApiError } from "./error-toast";

// ── Types ──────────────────────────────────────────────────────────────

/** KG auto-mode: how aggressively captures flow into memory. */
export type KgAutoMode = "manual" | "hybrid" | "auto";

/**
 * The extra human gate on top of `kgAutoMode` - hold these captures for a
 * person even when the mode would add them automatically.
 */
export type ReviewPolicy = "all" | "high_risk" | "none";

/**
 * One reason a capture waits for review, as the server's
 * list (`lib/kg/capture-policy.ts`) serves it. The settings page lists these;
 * a held row prints its own.
 */
export interface HoldReasonInfo {
  id: string;
  question: "run" | "trust" | "place" | "asked" | "clash" | "failed";
  /** Completes "Waiting because …". */
  sentence: string;
  /** The modes this reason holds a capture in. */
  modes: KgAutoMode[];
}

export interface AgentSettings {
  id: string;
  workspaceId: string;
  reviewPolicy: ReviewPolicy;
  /** Workspace ceiling for auto-inserting into shared rules. */
  kgAutoMode: KgAutoMode;
  /** Read a person's corrections to their agent for rules. */
  learnFromCorrections: boolean;
  /**
   * How long a rule may go without reaching any agent before it is retired.
   * `null` is "Never" and is the default - see `UnusedRetireDays`.
   */
  unusedRuleRetireDays: UnusedRetireDays | null;
  /**
   * Kinds the sweep never archives, whatever the window says.
   *
   * Never `null`: the empty array is "exempt nothing", which is the default
   * and a real decision a person can save. A second spelling of the same state
   * is one the form would have to reconcile.
   */
  unusedRuleRetireExemptKinds: LearningKind[];
  /** Who last moved the policy, and when. Receipt evidence, server-stamped. */
  unusedRuleRetireSetById: string | null;
  unusedRuleRetireSetAt: string | null;
  /**
   * That person as a NAME. Resolved server-side because the column has no FK
   * (a deleted user must not cascade a governance setting away), so the id
   * alone cannot be rendered and a missing account is a real, normal state.
   *
   * Every archived rule's receipt names who set the policy, so the tab where
   * that policy is revisited names them too.
   */
  unusedRuleRetireSetByName: string | null;
  /** What waits for review, and in which modes. Absent from an older server. */
  holdReasons?: HoldReasonInfo[];
}

/**
 * The three windows the setting offers.
 *
 * `null` is a value here, not a missing one: it is "Never", the default, and
 * the only way back off the policy once it is on.
 *
 * 60 is a floor rather than a starting point - a release-procedure rule is
 * correctly silent most weeks, and 7 days of silence is what makes the
 * /insights tile read "201 of 417 rules, never sent".
 */
export type UnusedRetireDays = 60 | 90 | 180;

/**
 * What a capture WAS, which the sweep can be told never to touch.
 *
 * Mirrors Prisma's `LearningKind`. `FACT` is the odd one: `kind` is a
 * column on Convention only, so every memory is FACT and exempting
 * it exempts the whole class. There is no finer cut in the schema to offer.
 */
export type LearningKind = "CONVENTION" | "PATTERN" | "GOTCHA" | "FACT";

export const LEARNING_KINDS: readonly LearningKind[] = [
  "CONVENTION",
  "PATTERN",
  "GOTCHA",
  "FACT",
];

/** What `GET …/agent-settings/unused-retire-preview?days=N` answers. */
export interface UnusedRetirePreview {
  days: UnusedRetireDays;
  /**
   * Whether the serve ledger can answer the question at all. `false` is a
   * normal state, not an error: it means the record is younger than the window
   * or the nightly roll-up has stalled, and nothing can be retired either way.
   */
  measured: boolean;
  /** When this workspace's serve record starts being trustworthy. */
  trackingSince: string | null;
  coveredThrough: string | null;
  /** `trackingSince + days` - the date this window becomes answerable. */
  availableFrom: string | null;
  activeRules: number;
  eligibleCount: number;
  /**
   * The most rules one run may archive, from the same `sweepCap` the sweep
   * applies. Sent because `eligibleCount` is the backlog, not the Sunday: a
   * workspace with 412 eligible and a cap of 50 loses 50 this week, and a
   * person told only the first number is being told the wrong one.
   */
  perRunCap: number;
  exemptCount: number;
  exemptByReason: Record<string, number>;
  rules: UnusedRetireRule[];
  rulesTruncated: boolean;
}

export interface UnusedRetireRule {
  kind: "CONVENTION" | "FACT";
  id: string;
  label: string;
  scopeLevel: "WORKSPACE" | "PROJECT";
  lastSignOfLife: string;
  lastServedAt: string | null;
}

/**
 * What Brain governance is still allowed to write.
 *
 * The endpoint (`PUT /agent-settings`) accepts more fields; this type is the
 * narrower client contract, so a caller cannot send a retired policy.
 * Retired: `agentsEnabled`, `allowedMode` / `allowedRoles` / `allowedUserIds`,
 * `maxConcurrentRunsPerUser`, `maxDailyRunsPerUser`, `chatWritePolicy`.
 */
export interface UpdateAgentSettingsPayload {
  reviewPolicy?: ReviewPolicy;
  kgAutoMode?: KgAutoMode;
  learnFromCorrections?: boolean;
  /** `null` turns the policy off. `undefined` leaves it untouched. */
  unusedRuleRetireDays?: UnusedRetireDays | null;
  /** The whole list, every time. Omitted leaves it untouched. */
  unusedRuleRetireExemptKinds?: LearningKind[];
}

export const agentSettingsKeys = {
  settings: (workspaceId: string) => ["agent-settings", workspaceId] as const,
  /** Keyed by the UNSAVED form, so moving the Select or a checkbox re-reads
   *  rather than showing the previous policy's number under the new label.
   *  The kinds are sorted into the key: the checkboxes push and filter, so the
   *  same set arrives in different orders and an unsorted key would refetch
   *  the identical question. */
  unusedRetirePreview: (
    workspaceId: string,
    days: number,
    exemptKinds: readonly string[],
  ) =>
    [
      "agent-settings-unused-preview",
      workspaceId,
      days,
      [...exemptKinds].sort().join(","),
    ] as const,
};

// ── Hooks ─────────────────────────────────────────────────────────────

/**
 * The workspace's settings, for the form.
 *
 * Not behind a feature flag: `reviewPolicy` and `kgAutoMode` decide what
 * happens to captures from every surface, so the page must show the
 * workspace's actual policy, not defaults.
 */
export function useAgentSettings(workspaceId: string) {
  return useQuery({
    queryKey: agentSettingsKeys.settings(workspaceId),
    queryFn: async () => {
      const res = await api.get<{
        success: boolean;
        data: AgentSettings;
      }>(`/workspaces/${workspaceId}/agent-settings`);
      return res.data.data;
    },
    enabled: !!workspaceId,
  });
}

/** Change the settings. */
export function useUpdateAgentSettings(workspaceId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: UpdateAgentSettingsPayload) => {
      const res = await api.put<{
        success: boolean;
        data: AgentSettings;
      }>(`/workspaces/${workspaceId}/agent-settings`, data);
      return res.data.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: agentSettingsKeys.settings(workspaceId),
      });
      // The preview too, by prefix, so every cached (days, kinds) pair goes:
      // saving changes the server's answer for combinations not on screen.
      queryClient.invalidateQueries({
        queryKey: ["agent-settings-unused-preview", workspaceId],
      });
      // No success toast: each dial saves on its own and says what is now
      // true ("Capture mode set to Hybrid."), which this hook cannot know.
    },
    onError: (error) => {
      toastApiError(
        "Couldn't save that setting",
        error,
        "update agent settings",
      );
    },
  });
}

/**
 * What the retirement policy would do at `days`, right now.
 *
 * A dry run, not an estimate: the endpoint runs the same predicate as the
 * weekly sweep. `enabled` keeps a Select still being moved, or a dialog that
 * may never open, from costing a corpus scan.
 */
export function useUnusedRetirePreview(
  workspaceId: string,
  days: UnusedRetireDays | null,
  exemptKinds: readonly LearningKind[],
  enabled = true,
) {
  // Sent on every call, even when empty: omitting `exempt` makes the server
  // fall back to the stored exemptions, which would show the count for the
  // protection the person just removed.
  const exempt = [...exemptKinds].sort().join(",");

  return useQuery({
    queryKey: agentSettingsKeys.unusedRetirePreview(
      workspaceId,
      days ?? 0,
      exemptKinds,
    ),
    queryFn: async () => {
      const res = await api.get<{
        success: boolean;
        data: UnusedRetirePreview;
      }>(
        `/workspaces/${workspaceId}/agent-settings/unused-retire-preview?days=${days}&exempt=${encodeURIComponent(exempt)}`,
      );
      return res.data.data;
    },
    // "Never" has nothing to preview, and asking for it would send `days=null`.
    enabled: !!workspaceId && days !== null && enabled,
    staleTime: 30_000,
  });
}
