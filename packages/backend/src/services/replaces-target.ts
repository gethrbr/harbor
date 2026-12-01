import { ConflictEntityType, ConventionStatus } from '@prisma/client';

import { visibleSpaceIds, visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { relationalIdsFromAtomKey } from '@/lib/kg/atom-keys';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import {
  incumbentRefKey,
  readActiveIncumbents,
  readIncumbentByRecommendation,
  type ConflictIncumbent,
  type IncumbentRef,
} from '@/services/conflict-incumbent';

/** Enough to tell one match from several; the reply never lists them. */
const MAX_MATCHES = 6;

/** The short id `harbor_record_learning` returns for a capture: `lrn_a3f1`. */
const LRN_ID = /^lrn_[a-z0-9]+$/i;

/**
 * An id as an agent quotes it, as the row holds it. Week-one review: the
 * record reply prints `#lrn_a3f1`, and the `#` failed `LRN_ID`; a reply that
 * names a live rule names it by its served id (`ka_conv_…`), which is no row's.
 * A phrase is left as it is.
 */
function bareId(named: string): string {
  if (/\s/.test(named)) return named;
  const id = named.replace(/^#/, '');
  const { conventionId, factId } = relationalIdsFromAtomKey(id);
  return conventionId ?? factId ?? id;
}

/**
 * The least a phrase must say before it may pick one rule out of everything the
 * caller can reach: here for `replaces`, and for a revoke's `contentMatch`
 * across every session (`StagingService.findOwnRules`). A few words of a rule
 * ("integer cents only") clear the bar; a token like "api" that appears in half
 * the brain does not. An id is matched exactly and needs neither.
 */
export const MIN_PHRASE_CHARS = 12;
export const MIN_PHRASE_WORDS = 2;

/** True when `phrase` says enough to pick a rule out by its words. */
export function isSpecificPhrase(phrase: string): boolean {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  return (
    words.length >= MIN_PHRASE_WORDS &&
    words.join(' ').length >= MIN_PHRASE_CHARS
  );
}

/**
 * A case-insensitive `contains` that matches the phrase as written. Prisma sends
 * it as `ILIKE '%' || $1 || '%'` and escapes nothing, so `%` and `_` in the
 * phrase are escaped here, along with the backslash (Postgres's LIKE escape).
 */
export function containsPhrase(phrase: string): {
  contains: string;
  mode: 'insensitive';
} {
  return {
    contains: phrase.replace(/[\\%_]/g, (ch) => `\\${ch}`),
    mode: 'insensitive',
  };
}

/**
 * What `replaces` named. `failed` is a lookup that threw: the capture still
 * lands, and the reply says the old rule could not be looked up.
 * `phrase_too_short` named no id and is too few words to match by
 * ({@link isSpecificPhrase}), so it was not used. `not_your_capture` is an
 * `lrn_` id none of the caller's captures has: those ids are per person, and
 * a rule by a different person is named by its own id or a phrase.
 */
export type ReplacesTarget =
  | { status: 'found'; rule: ConflictIncumbent }
  | { status: 'none' }
  | { status: 'several'; count: number }
  | { status: 'phrase_too_short' }
  | { status: 'not_your_capture' }
  | { status: 'failed' };

/**
 * The live rule `harbor_record_learning`'s `replaces` names, so a correction
 * takes its place in one call.
 *
 * `replaces` is an id (a rule's, memory's or proposal's own, or an `lrn_` id one
 * of the caller's captures returned) or a phrase of at least
 * {@link MIN_PHRASE_CHARS} characters and {@link MIN_PHRASE_WORDS} words,
 * matched case-insensitively and literally against live rules and memories the
 * caller may read, by any author.
 * Never throws: a capture is never blocked.
 */
export async function resolveReplacesTarget(args: {
  workspaceId: string;
  userId: string;
  replaces: string;
}): Promise<ReplacesTarget> {
  const { workspaceId, userId } = args;
  const named = bareId(args.replaces.trim());
  if (!named) return { status: 'none' };
  try {
    const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);
    // An id has no spaces; a phrase usually does, and is never an id.
    const { refs, ownCaptures } = /\s/.test(named)
      ? { refs: [], ownCaptures: 0 }
      : await refsById({ workspaceId, userId, id: named });
    const byId = await readActiveIncumbents(prisma, {
      workspaceId,
      refs,
      readableSpaceIds,
    });
    // Week-one live sim: Bob passed Alice's `lrn_5946` and was told it
    // matched no rule he can read, though he can. An `lrn_` id names only the
    // caller's own captures, so when none of theirs has it, that is the answer.
    if (byId.size === 0 && LRN_ID.test(named)) {
      return ownCaptures > 0
        ? { status: 'none' }
        : { status: 'not_your_capture' };
    }
    // Not an id, and too few words to pick one rule out by: not used, rather
    // than letting "api" replace whichever rule happens to contain it.
    if (byId.size === 0 && !isSpecificPhrase(named)) {
      return { status: 'phrase_too_short' };
    }
    const rules =
      byId.size > 0
        ? [...byId.values()]
        : [
            ...(
              await readActiveIncumbents(prisma, {
                workspaceId,
                refs: await refsByPhrase({
                  workspaceId,
                  phrase: named,
                  readableSpaceIds,
                }),
                readableSpaceIds,
              })
            ).values(),
          ];
    if (rules.length === 0) return { status: 'none' };
    if (rules.length > 1) return { status: 'several', count: rules.length };
    return { status: 'found', rule: rules[0] };
  } catch (error) {
    logger.warn('[capture] could not look up the rule `replaces` names', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'failed' };
  }
}

/**
 * Every live rule or memory an id could mean, and how many of the caller's own
 * captures carry it (an `lrn_` id means nothing else).
 */
async function refsById(args: {
  workspaceId: string;
  userId: string;
  id: string;
}): Promise<{ refs: IncumbentRef[]; ownCaptures: number }> {
  const { workspaceId, userId, id } = args;
  const captures = await prisma.stagedMemoryChunk.findMany({
    where: {
      workspaceId,
      // Short ids repeat across sessions, so only the caller's own count.
      userId,
      OR: [{ id }, { shortId: id }],
    },
    select: { recommendationId: true },
    take: MAX_MATCHES,
  });
  const recommendationIds = [
    id,
    ...captures
      .map((c) => c.recommendationId)
      .filter((r): r is string => Boolean(r)),
  ];
  const promoted = await Promise.all(
    [...new Set(recommendationIds)].map((recommendationId) =>
      readIncumbentByRecommendation(prisma, workspaceId, recommendationId)
    )
  );
  const refs: IncumbentRef[] = [
    { entityType: ConflictEntityType.CONVENTION, id },
    { entityType: ConflictEntityType.FACT, id },
    ...promoted.filter((r): r is IncumbentRef => r !== null),
  ];
  return {
    refs: [...new Map(refs.map((r) => [incumbentRefKey(r), r])).values()],
    ownCaptures: captures.length,
  };
}

/** The live rules and memories whose text contains the phrase. */
async function refsByPhrase(args: {
  workspaceId: string;
  phrase: string;
  readableSpaceIds: string[];
}): Promise<IncumbentRef[]> {
  const { workspaceId, phrase, readableSpaceIds } = args;
  const contains = containsPhrase(phrase);
  const [conventions, memories] = await Promise.all([
    prisma.convention.findMany({
      where: {
        workspaceId,
        status: ConventionStatus.ACTIVE,
        body: contains,
        OR: visibleScopeArms(readableSpaceIds, { multiTarget: true }),
      },
      select: { id: true },
      take: MAX_MATCHES,
    }),
    prisma.fact.findMany({
      where: {
        workspaceId,
        status: ConventionStatus.ACTIVE,
        content: contains,
        OR: visibleScopeArms(readableSpaceIds, { multiTarget: false }),
      },
      select: { id: true },
      take: MAX_MATCHES,
    }),
  ]);
  return [
    ...conventions.map((c) => ({
      entityType: ConflictEntityType.CONVENTION,
      id: c.id,
    })),
    ...memories.map((m) => ({
      entityType: ConflictEntityType.FACT,
      id: m.id,
    })),
  ];
}
