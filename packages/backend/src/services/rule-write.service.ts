/**
 * Write a rule: the whole path, for every surface that writes one.
 *
 * `ConventionService.create` / `.update` / `.archive` are the write. This adds
 * the audit row (`ContextEventService.append`) with the before/after snapshot.
 * It sits above `ConventionService` because that has callers with no human
 * actor (approve path, connector distillers, expiry sweep).
 */

import {
  ContextAction,
  ContextEntityType,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
} from '@prisma/client';

import { type ScopeTargets } from '@/lib/authz/scope-targets';
import {
  levenshteinSimilarity,
  normalize,
} from '@/lib/utils/string-similarity';
import { AppError } from '@/middleware/error-handler';

import {
  auditFieldsConvention,
  auditFieldsFact,
} from './context-event.service';
import type {
  ConventionWithRelations,
  UpdateConventionInput,
} from './convention.service';
import type { FactWithRelations } from './fact.service';
import { assertStatusPatchSkipsNoReview } from './review-skip-guard';
import { serviceRegistry } from './service-registry';

/** Who is writing. Both fields are resolved by the caller's auth, never by a model. */
interface RuleActor {
  workspaceId: string;
  userId: string;
}

export interface CreateRuleInput {
  body: string;
  category: ConventionCategory;
  /** Already read off the request body / tool args by the caller. */
  scope: ScopeTargets;
  status?: ConventionStatus;
  source?: ConventionSource;
}

/**
 * Create a rule: write it, then audit it.
 */
export async function createRule(
  actor: RuleActor,
  input: CreateRuleInput
): Promise<ConventionWithRelations> {
  const convention = await serviceRegistry.getConventionService().create({
    body: input.body,
    category: input.category,
    workspaceId: actor.workspaceId,
    createdById: actor.userId,
    spaceIds: input.scope.spaceIds,
    scopeLevel: input.scope.scopeLevel,
    status: input.status,
    ...(input.source && { source: input.source }),
  });

  // Fire-and-forget audit append. The service swallows errors when no `tx` is
  // passed, so a transient audit-write failure never masks a successful CREATE.
  void serviceRegistry.getContextEventService().append({
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    entityType: ContextEntityType.CONVENTION,
    entityId: convention.id,
    action: ContextAction.CREATE,
    after: auditFieldsConvention(convention),
  });

  return convention;
}

/**
 * The fields an update may carry, as the HTTP body shapes them.
 *
 * Kept as the union of `UpdateConventionInput` and the scope fields
 * (`spaceId`, `spaceIds`, `scopeLevel`) rather than narrowed: the service
 * reads the scope off the same object it writes, so the two cannot drift apart.
 */
type UpdateRulePatch = UpdateConventionInput & Record<string, unknown>;

/**
 * Update a rule: write the patch, then audit it.
 */
export async function updateRule(
  actor: RuleActor,
  conventionId: string,
  patch: UpdateRulePatch
): Promise<ConventionWithRelations> {
  const conventions = serviceRegistry.getConventionService();
  const existing = await conventions.getById(conventionId, actor.workspaceId);

  // An ownerId change is a stewardship transition and gets its own
  // action, so the "rules I own" filter and the weekly digest see a clean
  // signal. One audit row per request either way: the before/after diff still
  // shows everything that changed.
  const ownerIdRequested =
    'ownerId' in patch
      ? (patch.ownerId as string | null | undefined)
      : undefined;
  const ownerChanged =
    ownerIdRequested !== undefined &&
    (ownerIdRequested ?? null) !== (existing.ownerId ?? null);

  await assertStatusPatchSkipsNoReview(existing, patch.status);

  const convention = await conventions.update(
    conventionId,
    actor.workspaceId,
    patch
  );

  void serviceRegistry.getContextEventService().append({
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    entityType: ContextEntityType.CONVENTION,
    entityId: convention.id,
    action: ownerChanged ? ContextAction.OWNER_CHANGE : ContextAction.EDIT,
    before: auditFieldsConvention(existing),
    after: auditFieldsConvention(convention),
  });

  return convention;
}

/**
 * How close the caller's idea of the rule has to be to the stored one.
 *
 * Not equality: the model copies a rule out of a search result whose body may
 * have been truncated, and refusing on a trailing ellipsis would fail the safe
 * case constantly. 0.8 is the threshold `ConventionService` already uses for
 * "these are the same rule", so the two answers agree.
 */
const RETIRE_TEXT_SIMILARITY = 0.8;

/**
 * Retire a rule: ARCHIVE, the product's "this is not how we do it", deliberately
 * not a delete, so the History tab, the corpus ledger and every citation that
 * resolved to this row keep working.
 *
 * `expectedBody` is what the caller believes it is retiring, or `null` when the
 * caller has already shown the user the row (the library's archive button; an
 * agent has only an id from a search result). It is required so each caller
 * must answer the question.
 */
export async function retireRule(
  actor: RuleActor,
  conventionId: string,
  expectedBody: string | null
): Promise<ConventionWithRelations> {
  const conventions = serviceRegistry.getConventionService();
  const existing = await conventions.getById(conventionId, actor.workspaceId);

  if (
    expectedBody !== null &&
    levenshteinSimilarity(normalize(expectedBody), normalize(existing.body)) <
      RETIRE_TEXT_SIMILARITY
  ) {
    throw new AppError(
      'That id belongs to a different rule than the text you quoted. Search for the rule again and use the id from that result — do not retry with the same id.',
      409
    );
  }

  const convention = await conventions.archive(conventionId, actor.workspaceId);

  void serviceRegistry.getContextEventService().append({
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    entityType: ContextEntityType.CONVENTION,
    entityId: convention.id,
    action: ContextAction.ARCHIVE,
    before: auditFieldsConvention(existing),
    after: auditFieldsConvention(convention),
  });

  return convention;
}

/**
 * Retire a Fact row, {@link retireRule}'s twin for the other table: the
 * same archive (which takes it out of recall), the same ARCHIVE audit row. The Knowledge page's archive and
 * `harbor_revoke_learning` (#38a) both call it, so the two cannot drift.
 */
export async function retireMemory(
  actor: RuleActor,
  memoryId: string
): Promise<FactWithRelations> {
  const memories = serviceRegistry.getFactService();
  const existing = await memories.getById(memoryId, actor.workspaceId);

  const memory = await memories.archive(memoryId, actor.workspaceId);

  void serviceRegistry.getContextEventService().append({
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    entityType: ContextEntityType.FACT,
    entityId: memory.id,
    action: ContextAction.ARCHIVE,
    before: auditFieldsFact(existing),
    after: auditFieldsFact(memory),
  });

  return memory;
}

/**
 * A person vouches for a live rule an
 * agent recorded, so its recalled line stops saying "recorded by an agent, not
 * yet reviewed" and it enters at full weight, as a rule approved at /review
 * does.
 *
 * Idempotent: a rule that was not waiting (already reviewed, graduated, or
 * never an agent's) comes back unchanged, with no audit row.
 */
export async function markRuleReviewed(
  actor: RuleActor,
  conventionId: string
): Promise<ConventionWithRelations> {
  const conventions = serviceRegistry.getConventionService();
  const existing = await conventions.getById(conventionId, actor.workspaceId);

  const reviewed = await conventions.markReviewed(
    conventionId,
    actor.workspaceId
  );
  if (!reviewed) return existing;

  void serviceRegistry.getContextEventService().append({
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    entityType: ContextEntityType.CONVENTION,
    entityId: reviewed.id,
    action: ContextAction.APPROVE,
    before: auditFieldsConvention(existing),
    after: auditFieldsConvention(reviewed),
  });

  return reviewed;
}
