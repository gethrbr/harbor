import { ContextScopeLevel } from '@prisma/client';

import { prisma } from '@/lib/utils/db';

/**
 * The spaces a caller may see in the `/knowledge` tree.
 */
export const visibleSpaceIds = async (
  _userId: string,
  workspaceId: string
): Promise<string[]> => {
  const spaces = await prisma.space.findMany({
    where: { workspaceId },
    select: { id: true },
  });
  return spaces.map((space) => space.id);
};

/**
 * One arm of {@link visibleScopeArms}. Declared explicitly rather than as a
 * `Prisma.XWhereInput` because it must satisfy three different models -
 * `Convention`, `Skill` (both multi-target) and `Fact` (single) - and
 * naming any one of them would make the other two casts.
 */
export interface ReadableScopeArm {
  scopeLevel?: ContextScopeLevel;
  spaceId?: { in: string[] };
  spaceIds?: { hasSome: string[] };
}

/**
 * The atoms this principal may list, as the `OR` of a Prisma `where`, so a
 * caller never sees atoms filed inside Spaces they are not in.
 *
 * Both target columns are always used. `Convention` and `Skill` carry
 * `spaceIds[]` as the source of truth with `spaceId` mirroring the first
 * entry, but rows written before multi-target scope have the column set and the
 * array empty. `hasSome` alone would hide every one of them. The OR adds no
 * false positives: a rule targeting {Design, Engineering} genuinely names both.
 *
 * An empty `readableSpaceIds` is meaningful, not a no-op. It means "this
 * caller reaches no Space", and `{ in: [] }` / `{ hasSome: [] }` both match
 * nothing, so every space-scoped row disappears while workspace-scoped rows
 * stay. Do not add a `length === 0` early return: it would return an unfiltered
 * `where` and show the caller everything.
 *
 * There is no `scopeLevel: null` arm, unlike
 * `RecommendationFilters.readableSpaceIds`. These three columns are
 * `@default(WORKSPACE)` and non-nullable in `schema.prisma`; `Recommendation`'s
 * is nullable, which is why that one needs the extra arm.
 *
 * A space-scoped row naming no reachable space, or no space at all (a
 * data defect), matches nothing and is hidden. Fail-closed is the right
 * direction for a list.
 */
export const visibleScopeArms = (
  readableSpaceIds: string[],
  options: { multiTarget: boolean }
): ReadableScopeArm[] => {
  const arms: ReadableScopeArm[] = [
    { scopeLevel: ContextScopeLevel.WORKSPACE },
    { spaceId: { in: readableSpaceIds } },
  ];

  if (options.multiTarget) {
    arms.push({ spaceIds: { hasSome: readableSpaceIds } });
  }

  return arms;
};
