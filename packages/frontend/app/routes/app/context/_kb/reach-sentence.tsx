import { useMemo } from "react";

import type { SpaceReachResponse } from "@/lib/api/space-reach";

/**
 * The reach sentence.
 *
 * > applies to Platform and Frontend - 12 of 46 repos
 *
 * "2 Spaces" is our noun, "12 of 46 repos" is the user's.
 *
 * 1. Widening states what changes, not "are you sure?".
 * 2. A re-scope is a rewrite, so the fixed clause comes from the server
 *    (`rescopeSentence`).
 * 3. Repos are the unit of surprise: two Spaces can mean two repos or thirty.
 */

export interface ReachCount {
  /** How many repos the selection reaches, through the ladder. */
  repos: number;
  /** Every bound repo in the workspace - the denominator. */
  totalRepos: number;
  /** The Space names in the selection, in the order the picker holds them. */
  names: string[];
}

/**
 * The repos a `{scopeLevel, spaceIds}` selection reaches.
 *
 * A repo is counted once even when two selected Spaces both reach it. A repo
 * resolves to one Space today so the sum is the union, but `Math.min` guards
 * against a repo binding to two Spaces, where a naive sum would claim more
 * repos than the workspace has.
 */
export function reachOf(
  value: { scopeLevel: string; spaceIds: string[] },
  data: SpaceReachResponse | undefined,
): ReachCount | null {
  if (!data) return null;

  if (value.scopeLevel === "WORKSPACE") {
    return {
      repos: data.totalRepos,
      totalRepos: data.totalRepos,
      names: [],
    };
  }

  const selected = data.spaces.filter((s) => value.spaceIds.includes(s.id));
  const summed = selected.reduce((acc, s) => acc + s.repos, 0);
  return {
    repos: Math.min(summed, data.totalRepos),
    totalRepos: data.totalRepos,
    names: selected.map((s) => s.name),
  };
}

/** *"Platform and Frontend"* an Oxford-less list, because it is a UI phrase. */
function nameList(names: string[]): string {
  if (names.length === 0) return "no Space";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function ReachSentence({
  value,
  data,
  /**
   * The reach before this edit; it drives the consequence clause. Three states:
   *
   * - an object: this atom is stored with that reach, so a change is a change
   *   to something live; consequence shows once the picker moves.
   * - `null`: nothing is being changed (a create, or a read-only panel); no
   *   warning about a rewrite that is not happening.
   * - `undefined`: the caller is a re-scope surface (the bulk dialog), where
   *   the consequence sentence always applies.
   */
  before,
  /**
   * `false` drops the "applies to Platform and Frontend" line, for a caller
   * whose picker already names the selection (the rule drawer). The other two
   * lines say what the picker cannot: which repos no Space reaches, and what a
   * re-scope rewrites.
   */
  showApplies = true,
  className,
}: {
  value: { scopeLevel: string; spaceIds: string[] };
  data: SpaceReachResponse | undefined;
  before?: { scopeLevel: string; spaceIds: string[] } | null;
  showApplies?: boolean;
  className?: string;
}) {
  const after = useMemo(() => reachOf(value, data), [value, data]);
  // No numbers rather than invented ones. The picker is still usable; it just
  // does not get to claim a blast radius it could not read.
  if (!after || !data) return null;

  /**
   * Has the picker actually moved off what is stored?
   *
   * Not a reach delta: swapping Platform for Frontend when both hold four
   * repos changes the set and not the count, so the count cannot stand in for
   * "the user edited this".
   */
  const dirty = before
    ? before.scopeLevel !== value.scopeLevel ||
      before.spaceIds.length !== value.spaceIds.length ||
      before.spaceIds.some((id) => !value.spaceIds.includes(id))
    : false;
  const applies =
    value.scopeLevel === "WORKSPACE"
      ? "applies everywhere"
      : `applies to ${nameList(after.names)}`;
  const unreachable =
    value.scopeLevel === "PROJECT" && data.unreachableRepos > 0;
  const consequence = before === undefined || dirty;
  // Nothing left to say once the picker names the selection: no empty block
  // holding a gap in the drawer's well.
  if (!showApplies && !unreachable && !consequence) return null;

  return (
    <div className={`flex flex-col gap-1 ${className ?? ""}`}>
      {showApplies && (
        <p className="text-xs text-text-secondary">
          {/* No repo count here: the ratio answers a question the reader is not
              asking while they choose a scope. The consequence sentence below
              carries what matters when a rule is widened. */}
          <span className="font-medium text-text-primary">{applies}</span>
        </p>
      )}

      {/* Only a workspace-wide atom reaches a repo the ladder resolves to no
          Space, so widening by Space does not fix them. Said here because this
          is the moment the user believes they have covered the fleet. */}
      {unreachable && (
        <p className="text-xs text-text-tertiary">
          {data.unreachableRepos}{" "}
          {data.unreachableRepos === 1 ? "repo is" : "repos are"} in no Space,
          so only a workspace-wide rule reaches{" "}
          {data.unreachableRepos === 1 ? "it" : "them"}.
        </p>
      )}

      {/* The consequence clause shows only when there is a consequence: a
          warning that fires on a surface at rest gets skipped. `before ===
          undefined` means a re-scope surface (the bulk dialog), where it
          always applies. */}
      {consequence && (
        <p className="text-xs text-text-tertiary">{data.rescopeSentence}</p>
      )}
    </div>
  );
}
