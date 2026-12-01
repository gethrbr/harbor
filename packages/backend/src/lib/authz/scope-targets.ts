import { ContextScopeLevel } from '@prisma/client';

/**
 * The multi-target scope of a rule, read off a request and off a stored row.
 *
 * See `services/scope-tags.ts` (the graph half) and
 * `lib/validations/scope-targets.validation.ts` (the wire half).
 */
export interface ScopeTargets {
  scopeLevel: ContextScopeLevel;
  spaceIds: string[];
}

/**
 * Read the (multi-target) scope off a request body. Accepts the `spaceIds`
 * array and falls back to the legacy single `spaceId`, so the connectors, the
 * CLI bundle and every older client keep working unchanged.
 *
 * An explicitly empty `spaceIds` wins over a stale `spaceId`. The two
 * fields disagreeing is how a row is born `spaceId`-set / array-empty, a
 * shape that silently reaches nothing.
 *
 * `fallback` must be the stored level on an update, because that is what
 * `ConventionService.rescopeData` resolves against (`data.scopeLevel ??
 * existing.scopeLevel`). Defaulting to WORKSPACE here instead would ask
 * whoever manages the Space for workspace rights to widen a rule inside their own Spaces:
 * the permission check and the write would be answering different questions.
 */
export function readScopeTargets(
  body: Record<string, unknown>,
  fallback: ContextScopeLevel = ContextScopeLevel.WORKSPACE
): ScopeTargets {
  const scopeLevel =
    (body.scopeLevel as ContextScopeLevel | undefined) ?? fallback;

  /**
   * WORKSPACE zeroes the targets, exactly as `normalizeConventionScope` and
   * `normalizeSkillScope` do at the write end.
   *
   * The picker can leave a stale `spaceId` in the body when the level is
   * switched up to WORKSPACE. The service normalizes it away, but the audit row
   * is composed in the controller from what is read here, so without this
   * History would show a workspace-wide rule carrying a Space.
   */
  if (scopeLevel !== ContextScopeLevel.PROJECT) {
    return { scopeLevel, spaceIds: [] };
  }
  const { spaceIds, spaceId } = body;
  if (Array.isArray(spaceIds)) {
    return {
      scopeLevel,
      spaceIds: spaceIds.filter((v): v is string => typeof v === 'string'),
    };
  }
  return {
    scopeLevel,
    spaceIds: typeof spaceId === 'string' ? [spaceId] : [],
  };
}

/**
 * Was the scope touched at all? The trigger for a
 * destination-permission check on any update.
 *
 * Every caller uses this one definition. A check shaped `if (scopeLevel && …)`
 * would skip a body carrying only `spaceId`, letting a curator of Space A
 * PATCH `{spaceId: <B>}` and land a row in a Space they hold nothing at.
 *
 * `!== undefined`, not `in`: an explicit `spaceId: null` (clear the Space)
 * is a move and must be checked, and JSON bodies never carry `undefined`.
 *
 * The parameter names the three fields rather than taking
 * `Record<string, unknown>`, because a typed `UpdateConventionInput` is not
 * assignable to an index signature and a cast at every call site would let a
 * caller pass the wrong object.
 */
export function scopeTouched(patch: {
  scopeLevel?: unknown;
  spaceId?: unknown;
  spaceIds?: unknown;
}): boolean {
  return (
    patch.scopeLevel !== undefined ||
    patch.spaceId !== undefined ||
    patch.spaceIds !== undefined
  );
}

/**
 * The targets a stored row has, falling back to the single `spaceId`.
 *
 * A row can carry `spaceIds = {}` with `spaceId` set, and reading the empty
 * array as "targets nothing" would make an ordinary edit of that rule fail its
 * own source-permission check (`rescopeData` reads it the same way).
 */
export function storedScopeTargets(row: {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  /**
   * Optional because `Fact` is single-target: it has no `spaceIds`
   * column, only the mirror. Omitting it takes the `spaceId` branch, which
   * is the correct reading: the set lives in `spaceId`.
   */
  spaceIds?: string[];
}): ScopeTargets {
  if (row.spaceIds && row.spaceIds.length > 0) {
    return { scopeLevel: row.scopeLevel, spaceIds: row.spaceIds };
  }
  return {
    scopeLevel: row.scopeLevel,
    spaceIds: row.spaceId ? [row.spaceId] : [],
  };
}

/**
 * Did a re-scope actually move this row? Compares the target set, not the mirror
 * column: two rules can share `spaceId` and reach different fleets.
 *
 * Order-insensitive on purpose: tag order does not decide reach, so an audit
 * row that fires because `[A,B]` became `[B,A]` would put a non-fact into the
 * History tab.
 */
export function isScopeTransition(
  before: { scopeLevel: ContextScopeLevel; spaceIds: string[] },
  after: { scopeLevel: ContextScopeLevel; spaceIds: string[] }
): boolean {
  if (before.scopeLevel !== after.scopeLevel) return true;
  if (before.spaceIds.length !== after.spaceIds.length) return true;
  const seen = new Set(before.spaceIds);
  return after.spaceIds.some((id) => !seen.has(id));
}
