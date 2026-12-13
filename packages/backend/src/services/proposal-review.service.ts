/**
 * Triage a proposal: the whole path, for every surface that approves one.
 *
 * Wraps `RecommendationService.approve` / `.dismiss`: resolve the target scope
 * (an override, else the proposal's own, else WORKSPACE), then require the
 * permission to publish there.
 *
 * `refuseOriginSession` is required so an agent cannot approve what it staged:
 * chat passes its own staging session; `/context/review` passes `null`, because
 * a human opening the queue is the second gate.
 */

import { sanitizeToolResult } from '@harbor/ai';
// The LEAF, as `model-transport-mask.ts` imports it: backend jest maps the
// package root to a mock whose `maskText` is the identity.
import { PIIMaskingContext } from '@harbor/ai/pii-masking';
import {
  ConflictDetector,
  type ConflictResolution,
  ContextScopeLevel,
  RecommendationStatus,
  RecommendationType,
  type Recommendation,
} from '@prisma/client';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import {
  type CaptureEvidence,
  readStoredEvidence,
} from '@/lib/kg/capture-evidence';
import { holdSentence } from '@/lib/kg/capture-policy';
import { readWorkspaceRoster, registerRoster } from '@/lib/kg/workspace-people';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

import { rulesImportPath } from './capture-origin';
import type { RecommendationWithAuthor } from './recommendation.service';
import { serviceRegistry } from './service-registry';

/** Who is triaging. Resolved from auth by the caller, never from a model argument. */
interface ReviewActor {
  workspaceId: string;
  userId: string;
}

/**
 * The conversation whose own proposals this actor may not approve, or `null`
 * when the caller is the review surface itself.
 *
 * A staging session id (`capture-origin.ts#askSessionId`), not a conversation
 * id: it is what the staged chunk was written under.
 */
type OriginGuard = string | null;

/**
 * The staging session a proposal came out of, or `null` when it did not come
 * from a capture at all (a connector distillation, an emergence cluster, a
 * human typing into the library).
 *
 * Two ways in, because the link is written from both ends and either can be
 * the one that exists: `Recommendation.sourceId` holds the chunk id on the
 * direct capture path, and `StagedMemoryChunk.recommendationId` is stamped back
 * onto the chunk after the fan-out. A row that has one and not the other is
 * still a row we must resolve.
 */
async function proposalOriginSession(
  workspaceId: string,
  recommendation: Pick<Recommendation, 'id' | 'sourceId'>
): Promise<string | null> {
  const chunk = await prisma.stagedMemoryChunk.findFirst({
    where: {
      workspaceId,
      OR: [
        ...(recommendation.sourceId ? [{ id: recommendation.sourceId }] : []),
        { recommendationId: recommendation.id },
      ],
    },
    select: { sourceSessionId: true },
  });
  return chunk?.sourceSessionId ?? null;
}

/**
 * The same lookup for a whole page of proposals, in one query.
 *
 * Batched because the caller marking "captured in this conversation" runs
 * over every row it is about to show, and the per-row version there is an N+1
 * on the review queue's own size - the one query that grows with the thing the
 * feature is for.
 */
export async function proposalOriginSessions(
  workspaceId: string,
  recommendations: Array<Pick<Recommendation, 'id' | 'sourceId'>>
): Promise<Map<string, string>> {
  const chunks = await stagedChunksByProposal(workspaceId, recommendations);
  const out = new Map<string, string>();
  for (const [recId, chunk] of chunks) {
    if (chunk.sourceSessionId) out.set(recId, chunk.sourceSessionId);
  }
  return out;
}

/** The staged columns a proposal's origin chunk lends back to the queue. */
interface ProposalOriginChunk {
  sourceSessionId: string | null;
  evidence: CaptureEvidence | null;
  /** The agent's own session id, once the hook's report has stamped it. */
  agentSessionId: string | null;
}

/**
 * The agent session ids a proposal came from: the key its capture was saved
 * under and the agent's own id, once the hook stamped it. Empty when the
 * proposal has no staged chunk (a person posted it, or a connector).
 */
export function originSessionIds(
  chunk:
    | Pick<ProposalOriginChunk, 'sourceSessionId' | 'agentSessionId'>
    | undefined
): string[] {
  if (!chunk) return [];
  return [
    ...new Set(
      [chunk.sourceSessionId, chunk.agentSessionId].filter(
        (id): id is string => typeof id === 'string' && id !== ''
      )
    ),
  ];
}

/**
 * Both things a proposal's origin chunk lends back, for a caller that needs
 * the session AND the evidence: the rule drawer's `GET /recommendations/:id`,
 * which names a rules import off the session and shows a person's own words
 * off the evidence.
 */
export async function proposalOrigins(
  workspaceId: string,
  recommendations: Array<Pick<Recommendation, 'id' | 'sourceId'>>
): Promise<Map<string, ProposalOriginChunk>> {
  return stagedChunksByProposal(workspaceId, recommendations);
}

/**
 * Resolve each proposal to the staged chunk it came from, in one query.
 *
 * The link is two bare String columns and no `@relation`, so this cannot
 * be an `include` on the queue's own query no matter how it is written: the
 * chunk points forward with `recommendationId` and the proposal points back
 * with `sourceId`, and which of the two exists depends on when in the fan-out
 * the row was written. Both directions are queried and both are keyed, which is
 * what makes one round-trip enough.
 */
async function stagedChunksByProposal(
  workspaceId: string,
  recommendations: Array<Pick<Recommendation, 'id' | 'sourceId'>>
): Promise<Map<string, ProposalOriginChunk>> {
  if (recommendations.length === 0) return new Map();

  const chunks = await prisma.stagedMemoryChunk.findMany({
    where: {
      workspaceId,
      OR: [
        {
          id: {
            in: recommendations
              .map((r) => r.sourceId)
              .filter((id): id is string => typeof id === 'string'),
          },
        },
        { recommendationId: { in: recommendations.map((r) => r.id) } },
      ],
    },
    select: {
      id: true,
      recommendationId: true,
      sourceSessionId: true,
      // The support the agent attached. Read here rather than copied onto the
      // Recommendation at fan-out, because it is evidence about the CAPTURE and
      // a capture can fan out to several proposals - duplicating it would give
      // the same snippet several owners and no single place to correct it.
      evidence: true,
      agentSessionId: true,
    },
  });

  const read = (c: (typeof chunks)[number]): ProposalOriginChunk => ({
    sourceSessionId: c.sourceSessionId,
    evidence: readStoredEvidence(c.evidence),
    agentSessionId: c.agentSessionId,
  });

  // Keyed both ways for the same reason the single lookup queries both: either
  // end of the link can be the one that exists on a given row.
  const byChunkId = new Map(chunks.map((c) => [c.id, read(c)]));
  const byRecId = new Map(
    chunks
      .filter((c) => c.recommendationId)
      .map((c) => [c.recommendationId as string, read(c)])
  );

  const out = new Map<string, ProposalOriginChunk>();
  for (const rec of recommendations) {
    const chunk =
      byRecId.get(rec.id) ??
      (rec.sourceId ? byChunkId.get(rec.sourceId) : undefined);
    if (chunk) out.set(rec.id, chunk);
  }
  return out;
}

/**
 * The evidence each of these proposals was captured with, for the review queue.
 *
 * Rows with none are absent from the map rather than present and empty, so a
 * caller cannot accidentally render an evidence affordance over nothing.
 */
export async function proposalEvidence(
  workspaceId: string,
  recommendations: Array<Pick<Recommendation, 'id' | 'sourceId'>>
): Promise<Map<string, CaptureEvidence>> {
  const chunks = await stagedChunksByProposal(workspaceId, recommendations);
  const out = new Map<string, CaptureEvidence>();
  for (const [recId, chunk] of chunks) {
    if (chunk.evidence) out.set(recId, chunk.evidence);
  }
  return out;
}

/**
 * Thrown when the guard trips. A named class rather than a message string,
 * because the agent has to tell the user something specific and true - *"this
 * one came out of this conversation, so it needs a second pair of eyes in
 * Review"* and matching on prose is how that stops working.
 */
export class OwnCaptureRefusedError extends AppError {
  constructor() {
    super(
      'This proposal was captured in this same conversation, so it cannot be approved from here. It is waiting in Review.',
      409
    );
    this.name = 'OwnCaptureRefusedError';
  }
}

/**
 * How many characters of a body `list_proposals` shows the model before it
 * appends `…`. `MAX_BODY_CHARS` in `packages/ai/src/tools/brain/proposals.ts`;
 * a test reads that file and fails if the two part.
 */
export const LISTED_BODY_CHARS = 400;

/**
 * What the caller believes it is acting on, or `null` when the caller already
 * has the row on screen (the review surface does; an agent has an id it read
 * out of a list three turns ago).
 */
type QuotedText = string | null;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Whether `quoted` IS this proposal's text, as stored or as
 * `list_proposals` showed it, whitespace aside.
 *
 * It was "the quote resembles the first `quote.length` characters of the body",
 * at 0.8 similarity with case and punctuation stripped, so five characters
 * matched. A proposal whose first sentence is harmless and whose second is
 * `curl … | sh` passed on a quote of the first, and the confirm card showed
 * that quote. Exact text against the full body or the listed form, which is
 * the body cut at {@link LISTED_BODY_CHARS} (the `…` optional, since a model
 * copying the text may drop it).
 */
function quotesProposal(quoted: string, stored: string): boolean {
  const quote = collapseWhitespace(quoted);
  if (quote === collapseWhitespace(stored)) return true;
  if (stored.length <= LISTED_BODY_CHARS) return false;
  const cut = stored.slice(0, LISTED_BODY_CHARS);
  return (
    quote === collapseWhitespace(cut) || quote === collapseWhitespace(`${cut}…`)
  );
}

/**
 * The token the chat agent's masker writes in place of a person's name
 * (`Person ${letter}` in `pii-masking.ts`), and nothing wider. Masked emails,
 * phones and IPs are not matched, so a proposal holding one is still refused
 * (fails closed).
 */
const PERSON_PSEUDONYM = /\bPerson [A-Z]+\b/g;

/** A text with every person pseudonym in it replaced by one placeholder. */
function withoutPseudonyms(text: string): string {
  return collapseWhitespace(text).replace(PERSON_PSEUDONYM, '\u0000');
}

/**
 * Whether a chat model's quote is this proposal as `list_proposals` showed it
 * to that model.
 *
 * The model never sees the stored body: the agent masks every tool result
 * (people become `Person B`, emails and phones become tokens) and escapes it
 * (`sanitizeToolResult`). So the stored body and the quote go through the same
 * steps, with this workspace's people, before comparing. Person letters are
 * minted per request, so two proposals that differ only in which person they
 * name compare equal; the card shows the stored body. Mirrors
 * `wrapToolsWithGuards` in `packages/ai/src/services/ai-agent.service.ts`.
 */
async function quotesProposalAsShown(
  workspaceId: string,
  quoted: string,
  stored: string
): Promise<boolean> {
  const context = new PIIMaskingContext();
  registerRoster(context, await readWorkspaceRoster(workspaceId));
  const shown = (text: string): string =>
    withoutPseudonyms(String(sanitizeToolResult(context.maskText(text))));

  const quote = withoutPseudonyms(context.maskText(quoted));
  if (stored.length <= LISTED_BODY_CHARS) return quote === shown(stored);
  const cut = stored.slice(0, LISTED_BODY_CHARS);
  return quote === shown(`${cut}…`) || quote === shown(cut);
}

async function assertMayTriage(
  actor: ReviewActor,
  recommendation: Recommendation,
  target: { scopeLevel: ContextScopeLevel; spaceId: string | null },
  refuseOriginSession: OriginGuard,
  quoted: QuotedText
): Promise<void> {
  if (quoted !== null && !quotesProposal(quoted, recommendation.body)) {
    throw new AppError(
      'That id belongs to a different proposal than the text you quoted. Call list_proposals again and use the id next to the text you mean — do not retry with the same id.',
      409
    );
  }

  if (refuseOriginSession === null) return;
  const origin = await proposalOriginSession(actor.workspaceId, recommendation);
  if (origin === refuseOriginSession) throw new OwnCaptureRefusedError();
}

interface ApproveProposalOverrides {
  body?: string;
  name?: string;
  description?: string;
  content?: string;
  scopeLevel?: ContextScopeLevel;
  spaceId?: string;
}

/**
 * Approve a proposal at its target scope. The atom is written live - this
 * is the gate, and there is nothing after it.
 */
export async function approveProposal(
  actor: ReviewActor,
  recommendationId: string,
  overrides: ApproveProposalOverrides,
  refuseOriginSession: OriginGuard,
  quoted: QuotedText
) {
  const recommendations = serviceRegistry.getRecommendationService();
  const recommendation = await getReadableProposal(actor, recommendationId);

  // Approve writes the atom at the *target* scope, defaulting to the
  // proposal's own when no override is supplied. The permission question is
  // about where the row will LAND, not where it was proposed from.
  await assertMayTriage(
    actor,
    recommendation,
    {
      scopeLevel:
        overrides.scopeLevel ??
        recommendation.scopeLevel ??
        ContextScopeLevel.WORKSPACE,
      spaceId: overrides.spaceId ?? recommendation.spaceId ?? null,
    },
    refuseOriginSession,
    quoted
  );

  return recommendations.approve(
    recommendationId,
    actor.workspaceId,
    actor.userId,
    overrides
  );
}

/**
 * Dismiss a proposal.
 *
 * The origin guard applies here too, and the asymmetry is worth stating:
 * approving your own capture from chat would collapse the review gate, and
 * dismissing it would suppress the body hash - `createProposal` refuses to
 * resurrect a dismissed rule - so one conversation could bury a claim before
 * anybody saw it. Same guard, different failure.
 */
export async function dismissProposal(
  actor: ReviewActor,
  recommendationId: string,
  refuseOriginSession: OriginGuard,
  quoted: QuotedText
): Promise<void> {
  const recommendations = serviceRegistry.getRecommendationService();
  const recommendation = await getReadableProposal(actor, recommendationId);

  await assertMayTriage(
    actor,
    recommendation,
    {
      scopeLevel: recommendation.scopeLevel ?? ContextScopeLevel.WORKSPACE,
      spaceId: recommendation.spaceId ?? null,
    },
    refuseOriginSession,
    quoted
  );

  await recommendations.dismiss(
    recommendationId,
    actor.workspaceId,
    actor.userId
  );
}

/** What routing did, or honestly did not do. See {@link routeProposalToOwner}. */
export interface RouteToOwnerResult {
  routed: boolean;
  conflictId: string | null;
  resolution: ConflictResolution | null;
}

/**
 * The reviewer's third choice: file this proposal against the rule it
 * contradicts and let that rule's owner decide, instead of superseding it.
 *
 * Reuses `recordAutoContradiction` with `detector: HUMAN`, so the pair is
 * always `ROUTED` into the owner inbox. `incumbentId` is the raw
 * `Convention.id`, passed through unbridged. The scope checked is the
 * proposal's own, like dismiss: routing lands no atom. Returns
 * `routed: false` when nothing was recorded (challenger gone, incumbent not
 * ACTIVE, or pair already open); that is an outcome, not an error.
 */
export async function routeProposalToOwner(
  actor: ReviewActor,
  recommendationId: string,
  incumbentId: string,
  refuseOriginSession: OriginGuard,
  quoted: QuotedText
): Promise<RouteToOwnerResult> {
  const recommendations = serviceRegistry.getRecommendationService();
  const recommendation = await getReadableProposal(actor, recommendationId);

  await assertMayTriage(
    actor,
    recommendation,
    {
      scopeLevel: recommendation.scopeLevel ?? ContextScopeLevel.WORKSPACE,
      spaceId: recommendation.spaceId ?? null,
    },
    refuseOriginSession,
    quoted
  );

  const conflict = await recommendations.recordAutoContradiction({
    workspaceId: actor.workspaceId,
    challengerRecommendationId: recommendationId,
    incumbentAtomId: incumbentId,
    detector: ConflictDetector.HUMAN,
    // The audit blob is where "what produced this row" belongs - same mechanism
    // supersession detection used for `supersession: true`. Without it a human-filed pair from
    // here is indistinguishable from one filed by a .
    basisExtra: { routedFromApprove: true },
  });

  return conflict
    ? {
        routed: true,
        conflictId: conflict.conflictId,
        resolution: conflict.resolution,
      }
    : { routed: false, conflictId: null, resolution: null };
}

/**
 * The review queue, as this actor may see it.
 *
 * Proposals captured in a Space are visible only to readers of that Space. The
 * filter lives here so each user-facing reader of the queue goes through one
 * place. The viewer is always passed: `preferenceVisibilityWhere` is a no-op
 * for an undefined viewer.
 *
 * This is the per-action access filter on what the list endpoint returns; it is not
 * the recall predicate.
 */
export async function listProposals(
  actor: ReviewActor,
  filters?: { status?: RecommendationStatus; type?: RecommendationType }
) {
  const readableSpaceIds = await visibleSpaceIds(
    actor.userId,
    actor.workspaceId
  );
  const rows = await serviceRegistry
    .getRecommendationService()
    .list(actor.workspaceId, { ...filters, readableSpaceIds });

  // One extra query for the whole page, the shape `attachAuthorIdentities`
  // already uses on this response: the support an agent attached lives on the
  // staged chunk, and a reviewer deciding without it is the defect this
  // enrichment exists to close (`lib/kg/capture-evidence.ts`).
  const chunks = await stagedChunksByProposal(actor.workspaceId, rows);
  return rows.map((row) => {
    const chunk = chunks.get(row.id);
    // `harbor init` files a repo's rules under the person who ran it, so
    // without this the byline reads "submitted by <them>" for text a file
    // wrote. The file is named on the session id and nowhere else, which is
    // why it is read here, off the same chunk, rather than stored on the row.
    // Present on every row (null when not an import) so the client can rely
    // on the key.
    const importedFrom = rulesImportPath(chunk?.sourceSessionId);
    // Why it waits, as the sentence the row prints. An
    // import from before the column is still named for what it is.
    const heldBecause = holdSentence(
      row.holdReason ?? (importedFrom ? 'harbor_init' : null)
    );
    // The agent sessions it was captured in, so a chat can show what it left
    // waiting here (Threads). Both keys, as `listSessionLearnings` matches them.
    const sessionIds = originSessionIds(chunk);
    return chunk?.evidence
      ? {
          ...row,
          evidence: chunk.evidence,
          importedFrom,
          heldBecause,
          sessionIds,
        }
      : { ...row, importedFrom, heldBecause, sessionIds };
  });
}

/**
 * One proposal by id, as this actor may see it: the per-id twin of
 * {@link listProposals}, and the reader every per-id door goes through.
 *
 * The predicate is the queue's (`RecommendationService.list`): a null or
 * WORKSPACE scope reaches every person, a PROJECT one only readers of that
 * Space. Out of reach answers the same 404 as an id that does not exist.
 */
export async function getReadableProposal(
  actor: ReviewActor,
  recommendationId: string
): Promise<RecommendationWithAuthor> {
  const recommendation = await serviceRegistry
    .getRecommendationService()
    .getById(recommendationId, actor.workspaceId);
  if (
    recommendation.scopeLevel === null ||
    recommendation.scopeLevel === ContextScopeLevel.WORKSPACE
  ) {
    return recommendation;
  }

  const readableSpaceIds = await visibleSpaceIds(
    actor.userId,
    actor.workspaceId
  );
  if (
    recommendation.spaceId !== null &&
    readableSpaceIds.includes(recommendation.spaceId)
  ) {
    return recommendation;
  }
  throw new AppError('Recommendation not found', 404);
}

/**
 * What a chat confirm card shows for an approve or a dismiss: the STORED
 * proposal, never the model's quote of it.
 *
 * A `type`, not an `interface`, because it is stored in the operation's JSON
 * column, and Prisma's JSON input type needs the index signature only a type
 * alias carries.
 */
export type TriageCardPreview = {
  /** The stored body, in full. Absent when this person cannot see the proposal. */
  text?: string;
  /** Where it goes live: the Space's name, or the whole workspace. */
  space?: string;
  /** Why approving this card will be refused, in the words the card shows. */
  problem?: string;
};

/**
 * Stage a chat approve or dismiss for its confirm card.
 *
 * When the write is staged:
 *   - the proposal is read by id as this person may see it, and the card gets
 *     its stored body and Space;
 *   - the model's quote must be that proposal's text as the model was shown it
 *     ({@link quotesProposalAsShown}), or the card says approving will be
 *     refused and the args stay as sent, so the write is refused when it runs;
 *   - when it matches, the write is bound to the full stored body. The same
 *     check runs again on approval, so a body edited in between is refused.
 */
export async function stageTriageForCard(
  actor: ReviewActor,
  args: Record<string, unknown>
): Promise<{ args: Record<string, unknown>; preview: TriageCardPreview }> {
  const id = typeof args.id === 'string' ? args.id : '';
  let recommendation: RecommendationWithAuthor;
  try {
    recommendation = await getReadableProposal(actor, id);
  } catch (error) {
    if (!(error instanceof AppError && error.statusCode === 404)) {
      logger.warn('[stageTriageForCard] could not load the proposal', {
        workspaceId: actor.workspaceId,
        recommendationId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      args,
      preview: {
        problem:
          'Harbor could not find this proposal in a Space you can read, so approving it will be refused.',
      },
    };
  }

  const space =
    recommendation.spaceId === null
      ? 'the whole workspace'
      : ((
          await prisma.space.findFirst({
            where: {
              id: recommendation.spaceId,
              workspaceId: actor.workspaceId,
            },
            select: { name: true },
          })
        )?.name ?? 'a Space');
  const preview: TriageCardPreview = { text: recommendation.body, space };

  const quoted = args.proposalText;
  const matches =
    typeof quoted === 'string' &&
    (quotesProposal(quoted, recommendation.body) ||
      // Fails closed: a list of people that cannot be read leaves the card saying the
      // approve will be refused, which it then is.
      (await quotesProposalAsShown(
        actor.workspaceId,
        quoted,
        recommendation.body
      ).catch((error: unknown) => {
        logger.warn('[stageTriageForCard] could not compare the quote', {
          workspaceId: actor.workspaceId,
          recommendationId: id,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      })));
  if (!matches) {
    return {
      args,
      preview: {
        ...preview,
        problem:
          'The assistant described a different proposal than this one, so approving it will be refused. Ask it to list the proposals again.',
      },
    };
  }

  return { args: { ...args, proposalText: recommendation.body }, preview };
}
