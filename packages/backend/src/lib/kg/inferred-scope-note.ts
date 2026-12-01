/**
 * Say so when a Space was guessed rather than stated.
 *
 * A partner binds repo A to the Space "Backend". A developer opens repo B,
 * which is bound to nothing. The hook sends repo B's git remote, no binding
 * matches, and rung 2 of `context-scope-resolver` says: if the workspace has
 * exactly one bound Space, use it. Repo B's sessions are served Backend's
 * rules, and repo B's learnings are filed in Backend.
 *
 * That rung is intended. Without it, a workspace that binds one repo in onboarding
 * and works in several gets a brain that is quiet everywhere else. But nothing
 * in the output said the Space was a guess, so an agent could not tell "these
 * are this repo's rules" from "these are the only Space anyone bound". One
 * line fixes that without taking the recall away.
 *
 * Only the two rungs that never identified the repo count as a guess.
 * `origin-binding` is the repo's own remote and `explicit-space` is the
 * caller naming it outright, so both are facts. `recent-repo-binding` is the
 * same person's own last repo-identified recall minutes earlier: it identifies
 * the repo by a different key and then reads its real binding, so the Space
 * still comes from a binding.
 */
import type { PrismaClient } from '@prisma/client';

import type { ResolutionSource } from '@/services/context-scope-resolver';

/** The rungs that reached a Space without the caller's repo ever naming one. */
const INFERRED_SOURCES: ReadonlySet<ResolutionSource> = new Set([
  'single-ws-repo-space',
  'single-space',
]);

/** Why each guessed rung fired, in the words the agent reads. */
const WHY: Record<string, string> = {
  'single-ws-repo-space':
    'this repo is bound to no Space, and it is the only Space bound in this workspace',
  'single-space':
    'this repo is bound to no Space, and it is the only Space you belong to',
};

/**
 * One line to prepend to a recall block, or `null` when the Space was stated
 * rather than guessed.
 *
 * The Space name goes through the caller's transport masker like the rest of
 * the block, so compose this into the block before masking, never append it to
 * the masked string.
 */
export async function inferredScopeNote(
  prisma: PrismaClient,
  workspaceId: string,
  resolvedSpaceId: string | null,
  resolutionSource: ResolutionSource
): Promise<string | null> {
  if (!resolvedSpaceId) return null;
  if (!INFERRED_SOURCES.has(resolutionSource)) return null;

  const space = await prisma.space.findFirst({
    where: { id: resolvedSpaceId, workspaceId },
    select: { name: true },
  });
  if (!space?.name) return null;

  const why = WHY[resolutionSource] ?? 'this repo is bound to no Space';
  return `_Space inferred: ${space.name}. These rules were chosen because ${why}. Bind this repo to a Space to make it explicit._`;
}

/** Prepend {@link inferredScopeNote}'s line to a block, when there is one. */
export function withInferredScopeNote(
  block: string,
  note: string | null
): string {
  if (!note) return block;
  return block ? `${note}\n\n${block}` : note;
}
