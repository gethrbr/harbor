// Shapes the review queue takes and returns.

import {
  ConflictDecider,
  ConflictLabel,
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  Prisma,
  RecommendationSourceType,
  RecommendationStatus,
  RecommendationType,
} from '@prisma/client';
import type { Recommendation, Fact } from '@prisma/client';

import { type AuthorIdentityPayload } from '@/lib/kg/author-identity';
import { type ReportingSessionFootprint } from '@/lib/kg/injection-footprint';
import { STORED_FACT_ID_KEY } from '@/lib/kg/stored-values';

import { type IncumbentEntityType } from '../conflict-incumbent';
import type { ResolveConflictAction } from './helpers';
import type { ResolvedScope } from './scope';

/**
 * Narrowing for `listRoutedConflicts`. Both fields exist for the staleness
 * sweep; the `/review` controller passes neither
 * and is byte-for-byte unaffected.
 */
export interface ListRoutedConflictsOptions {
  /**
   * Restrict to these conflict ids. An EMPTY array means "none" and
   * short-circuits - it must never widen back to the whole queue.
   */
  ids?: string[];
  /** Overrides `MAX_ROUTED_CONFLICTS`. Pass `ids.length` to disable the cap. */
  limit?: number;
  /**
   * The Spaces the reader reaches. Same contract as
   * `RecommendationFilters.readableSpaceIds`: `undefined` is unfiltered, for
   * the owner nudges that address one owner by conflict id; an empty array
   * reaches no Space. The inbox, a user-facing read, always sets it.
   */
  readableSpaceIds?: string[];
}

/**
 * The proposals a reader with these Spaces may read, as the `OR` of a
 * `Recommendation` where. The review queue's predicate, shared with the
 * conflict inbox so the two agree about one proposal.
 *
 * A null `scopeLevel` reads as WORKSPACE, as every other consumer treats the
 * column; omitting the null arm would hide those rows from everyone.
 *
 * Exported for `GET /context/overview/activity`, which prints proposal bodies
 * to anyone in the workspace and must agree with this queue about which they may read.
 */
export function readableProposalArms(
  readableSpaceIds: string[]
): Prisma.RecommendationWhereInput[] {
  return [
    { scopeLevel: null },
    { scopeLevel: ContextScopeLevel.WORKSPACE },
    { spaceId: { in: readableSpaceIds } },
  ];
}

/**
 * Who put one side of a pair there, and the
 * person's own words when they stated it to their agent. `author` is
 * `{ name, email }` rather than a composed string, because the browser names
 * people with its own copy of the rule (`lib/utils/display-name.ts`).
 */
export interface RuleVoice {
  author: { name: string | null; email: string } | null;
  statedBy: string | null;
}

/** One row of the owner inbox - a routed conflict with both live bodies resolved. */
export interface RoutedConflictDTO {
  id: string;
  detectedAt: Date;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  /**
   * The projected blast radius, and the population it is over. It counts
   * `session_citations` rows, which exist only for a session that closed and
   * reported, so it is "reporting sessions", not all runs.
   */
  reportingSessions: ReportingSessionFootprint;
  /** Which ladder rung fired (audit/"why B is suggested"). */
  decidedBy: ConflictDecider | null;
  /** The merits winner ignoring owner-lock - drives the card's "keep-new suggested". */
  substantiveVerdict: string | null;
  /**
   * CONTRADICTS for an opposed pair, DUPLICATE or REFINES for a capture held
   * beside a similar live rule. The card words them differently and suggests no
   * winner for the second kind.
   */
  label: ConflictLabel;
  detectorScore: number | null;
  incumbent: {
    id: string;
    /** 3c - a rule (CONVENTION) or a fact (FACT). */
    entityType: IncumbentEntityType;
    body: string;
    category: ConventionCategory;
    ownerId: string | null;
    source: ConventionSource;
    createdAt: Date;
  } & RuleVoice;
  /**
   * The challenger has two shapes the card must tell apart:
   *
   * - `PROPOSAL` (the auto path): a pending `Recommendation`. Nothing is served
   *   yet; the owner decides whether to let it in.
   * - `LANDED` (supersession): a `Convention` a human already approved. Both
   *   rules are live and injected now, which is why the pair is worth a click.
   *
   * A discriminated union rather than two optional ids, so a reader cannot
   * forget the branch and render "approve this proposal" over a live rule.
   */
  challenger: (
    | {
        kind: 'PROPOSAL';
        recommendationId: string;
        body: string;
        category: ConventionCategory | null;
        sourceType: RecommendationSourceType | null;
        provenance: Prisma.JsonValue | null;
        createdAt: Date;
      }
    | {
        kind: 'LANDED';
        conventionId: string;
        body: string;
        category: ConventionCategory | null;
        sourceType: RecommendationSourceType | null;
        provenance: Prisma.JsonValue | null;
        createdAt: Date;
      }
  ) &
    RuleVoice;
}

export interface ResolveConflictResult {
  conflictId: string;
  resolution: ConflictResolution;
  /** Set on KEEP_CHALLENGER / KEEP_BOTH - the newly-minted winner Convention. */
  conventionId?: string;
  /**
   * Set instead of `conventionId` when the winner is a memory: a FACT
   * proposal goes live as a Fact, never as a rule.
   */
  factId?: string;
  /** TRUE when the conflict was already resolved with this same action (idempotent replay). */
  idempotent?: boolean;
}

/** The side a resolved conflict put live: a Convention, or a Fact. */
export interface LiveWinner {
  id: string;
  /** What the receipt quotes: a rule's body, a memory's content. */
  body: string;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
}

/**
 * The `FACT_UPSERT` payload for a memory going live. One builder for
 * both approvers, so a memory a person approved and one a settle put live
 * reach the graph alike.
 */
export function factUpsertPayload(
  recommendation: Pick<
    Recommendation,
    'workspaceId' | 'provenance' | 'expiresAt'
  >,
  memory: Pick<Fact, 'id' | 'name' | 'content' | 'type' | 'category'>,
  scope: ResolvedScope,
  autoProvisional: boolean
): Prisma.JsonObject {
  return {
    [STORED_FACT_ID_KEY]: memory.id,
    name: memory.name,
    content: memory.content,
    type: memory.type,
    category: memory.category,
    scopeLevel: scope.scopeLevel,
    workspaceId: recommendation.workspaceId,
    spaceId: scope.spaceId,
    // Provenance gives a Slack-sourced fact the same citation line
    // ("via Slack · date · [open ↗]") a convention gets.
    provenance: recommendation.provenance ?? undefined,
    // Carry the expiry horizon onto the atom for display; the
    // relational row is the sweep's source of truth.
    expiresAt: recommendation.expiresAt
      ? recommendation.expiresAt.toISOString()
      : undefined,
    autoProvisional,
  };
}

export interface ResolveRoutedConflictArgs {
  conflictId: string;
  workspaceId: string;
  resolvedById: string;
  action: ResolveConflictAction;
  /** The rule the owner wrote in place of both - required iff `action === 'MERGE'`. */
  mergedBody?: string;
  /**
   * The settle is Harbor's own policy, not a
   * reviewer's choice, and the record says so: the winner takes the old rule's
   * place at the old rule's reach, enters on the same trial any unattended
   * rule gets, the receipt reads "a newer rule replaced it", and
   * `basis.humanApproved` stays false. A person's attested words
   * (`basis.personStated`) still name them and still enter at full weight.
   */
  newestWins?: boolean;
}

/** One "a fact you used was corrected" receipt for a session. */
export interface SessionCorrectionDTO {
  id: string;
  conflictId: string;
  supersededAtomId: string;
  /** Body of the now-stale rule (its Convention is archived but still readable). */
  supersededBody: string | null;
  winnerAtomId: string | null;
  /** Body of the rule that replaced it, when there was one. */
  winnerBody: string | null;
  /**
   * The replacing rule is an agent's that
   * no person has reviewed (`autoProvisional`, and no connector author, whose
   * receipt already names its source). The session is told so, rather than
   * only "follow the new one".
   */
  winnerUnreviewed: boolean;
  createdAt: Date;
}

/**
 * Rubber-stamp telemetry for one class of owner-resolved conflicts
 * (`substantiveVerdict x scopeLevel`). Reports how often the owner agreed with
 * the ladder's merits verdict; a near-100% accept ratio on a real sample
 * suggests rubber-stamping. Measurement only; it changes no behavior.
 */
export interface ConflictTelemetryClassDTO {
  substantiveVerdict: string | null;
  scopeLevel: ContextScopeLevel;
  /** Owner-resolved conflicts in this class (accepted + overridden + falseAlarms). */
  resolved: number;
  /** Owner picked the ladder's merits winner. */
  accepted: number;
  /** Owner picked against the ladder's merits winner. */
  overridden: number;
  /** Owner said "these don't conflict" (KEEP_BOTH) - a detector over-flag, not a ladder call. */
  falseAlarms: number;
  /** accepted / (accepted + overridden); null when the owner made no real-conflict call. */
  acceptRatio: number | null;
  /** Enough resolved and almost always accepted: probable rubber-stamping. */
  rubberStampRisk: boolean;
}

export interface ConflictTelemetryDTO {
  classes: ConflictTelemetryClassDTO[];
  totals: {
    resolved: number;
    accepted: number;
    overridden: number;
    falseAlarms: number;
    acceptRatio: number | null;
  };
}

export const RECOMMENDATION_INCLUDE = {
  corrections: {
    include: {
      createdBy: {
        select: { id: true, name: true, email: true, avatar: true },
      },
    },
  },
  resolvedBy: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  // Who recorded the underlying capture, so the inbox can attribute a row.
  // Attribution only; it does not gate visibility.
  originator: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  fact: true,
} satisfies Prisma.RecommendationInclude;

export type RecommendationWithRelations = Prisma.RecommendationGetPayload<{
  include: typeof RECOMMENDATION_INCLUDE;
}>;

/**
 * A proposal plus the person who wrote the
 * source text, resolved out of `provenance.identityId`.
 *
 * A separate type rather than a field on the one above, because it is a
 * separate QUERY: the id lives in a JSON column, so there is no relation for
 * Prisma to include and the reader-facing paths batch-resolve it
 * (`attachAuthorIdentities`). Internal callers keep the cheaper shape.
 */
export type RecommendationWithAuthor = RecommendationWithRelations & {
  authorIdentity: AuthorIdentityPayload | null;
};

export interface RecommendationFilters {
  status?: RecommendationStatus;
  type?: RecommendationType;
  /**
   * The Spaces this caller may read, from
   * `lib/authz/knowledge-scope.visibleSpaceIds`.
   *
   * `undefined` means unfiltered; each path facing a person must set it
   * (`proposal-review.listProposals` does, unconditionally). An empty array is
   * not the same as `undefined`: it means "this caller reaches no Space", which
   * hides every PROJECT-scoped proposal. Do not collapse the two with `?.length`.
   */
  readableSpaceIds?: string[];
}

export interface ApproveEdits {
  body?: string;
  name?: string;
  description?: string;
  content?: string;
  scopeLevel?: 'WORKSPACE' | 'PROJECT';
  spaceId?: string;
}

export interface ApproveResult {
  recommendationId: string;
  conventionId?: string;
  factId?: string;
}
