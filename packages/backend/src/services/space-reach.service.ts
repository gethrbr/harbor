/**
 * How many repos each Space reaches, the arithmetic behind a re-scope.
 *
 * Moved out of `fleet.controller.ts` (cloud)
 * because Spaces and their repo bindings are core, and the rule drawer, the
 * bulk re-scope dialog and the Spaces tab quote it in the local edition too.
 * The fleet's repo page still reads it from here.
 */

import { prisma } from '@/lib/utils/db';
import { resolveContextScope } from '@/services/context-scope-resolver';
import { REAL_REPO_BINDINGS } from '@/utils/origin-url';

/**
 * What a re-scope means, said once, on the wire beside the numbers.
 *
 * Design note: *"a re-scope is a rewrite, so the dialog says 'this changes what
 * these atoms reach, from now on.'"* and widening states the delta, never
 * *"are you sure?"*.
 */
export const RESCOPE_SENTENCE =
  'This changes which repos these items reach, from now on. Sessions already served keep their history.';

interface SpaceReachArithmetic {
  spaces: { id: string; name: string; repos: number }[];
  totalRepos: number;
  unreachableRepos: number;
  /** Indexed for the per-row blast radius, which asks about one Space at a time. */
  reposBySpace: ReadonlyMap<string, number>;
  nameBySpace: ReadonlyMap<string, string>;
}

/**
 * How many repos each Space actually reaches - the one computation.
 *
 * Extracted because it has two readers. The scope dialog
 * quotes it while a user edits a selection, and the fleet row quotes it as the blast
 * radius of a verb about to fire. Two copies of *"repos in a Space"* is the
 * shape we have found six times, and the failure mode is specific: the dialog
 * would promise one number and the button would cause another.
 */
export async function computeSpaceReach(
  workspaceId: string
): Promise<SpaceReachArithmetic> {
  const [bindings, spaces, unboundFallback] = await Promise.all([
    // Repos only: the reserved "work outside a repo" row is not a repo a Space
    // reaches.
    prisma.repoBinding.findMany({
      where: { workspaceId, ...REAL_REPO_BINDINGS },
      select: { spaceId: true },
    }),
    prisma.space.findMany({
      where: { workspaceId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    // Through the LADDER, not `binding.spaceId`.
    // An unbound repo is served its workspace's single Space through
    // rung 2, so it belongs to that Space's count; reading the column here
    // under-counts exactly the repos the fleet table renders as ` - unbound`.
    resolveContextScope({ workspaceId, access: 'system' }),
  ]);

  const reposBySpace = new Map<string, number>();
  let unreachableRepos = 0;
  for (const b of bindings) {
    const tie = b.spaceId ?? unboundFallback.resolvedSpaceId;
    if (!tie) {
      unreachableRepos++;
      continue;
    }
    reposBySpace.set(tie, (reposBySpace.get(tie) ?? 0) + 1);
  }

  return {
    spaces: spaces.map((p) => ({
      id: p.id,
      name: p.name,
      repos: reposBySpace.get(p.id) ?? 0,
    })),
    totalRepos: bindings.length,
    unreachableRepos,
    reposBySpace,
    nameBySpace: new Map(spaces.map((p) => [p.id, p.name])),
  };
}
