import { ContextScopeLevel, Prisma } from '@prisma/client';
import type { ContextAction, ContextEntityType } from '@prisma/client';

import { storedScopeTargets } from '@/lib/authz/scope-targets';
import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';

// Append-only audit log for every Convention / Skill / Fact /
// Recommendation / KnowledgeSource lifecycle action.
//
// Two write paths:
//   1. Inside a tx (recommendation.service approve / dismiss): pass `tx` so the
//      audit row is atomic with the action it records. A failed append rolls the
//      whole approval back, because a missing audit row is worse than a failed
//      approval the user can retry.
//   2. Fire-and-forget (entity-service create / update / archive direct
//      mutations): omit `tx`. A failed append logs a warning and is swallowed so
//      the mutation's success is not masked by a transient audit-write failure.
//      The data lost is one history row.
//
// Privacy: never persist the full row body. `before` / `after` carry only the
// diffed scalar columns (status / scopeLevel / spaceId / body summary trimmed
// to 140 chars / category / kind).

type ContextEventPrismaClient = Pick<Prisma.TransactionClient, 'contextEvent'>;

interface AppendInput {
  workspaceId: string;
  actorId: string;
  entityType: ContextEntityType;
  entityId: string;
  action: ContextAction;
  before?: Prisma.JsonValue | null;
  after?: Prisma.JsonValue | null;
}

interface ListInput {
  workspaceId: string;
  /**
   * The Spaces this caller may read, from
   * `visibleSpaceIds`. Required, not optional: an optional parameter
   * is how the three libraries' `findMany` twins got isolated in the Space-isolation fix while
   * this one did not. A caller that genuinely wants the whole tenant has to
   * type the empty intent out loud.
   */
  readableSpaceIds: string[];
  entityType?: ContextEntityType;
  entityId?: string;
  cursor?: string;
  take?: number;
}

interface ContextEventListItem {
  id: string;
  workspaceId: string;
  actorId: string;
  entityType: ContextEntityType;
  entityId: string;
  action: ContextAction;
  before: Prisma.JsonValue | null;
  after: Prisma.JsonValue | null;
  occurredAt: Date;
}

interface ListResult {
  events: ContextEventListItem[];
  nextCursor: string | null;
}

const DEFAULT_TAKE = 50;
const MAX_TAKE = 200;

/**
 * The Space(s) an audit row belongs to, read off the snapshot the row already
 * carries.
 *
 * Derived here rather than passed by each `append` call site. A parameter every
 * caller must remember is one a caller will forget, and forgetting it fails
 * open: the row lands scope-less and therefore workspace-visible.
 *
 * It goes through `storedScopeTargets`, the reader for a stored row, not
 * `readScopeTargets`, the reader for a wire body. The two differ on one shape: an
 * empty `spaceIds` next to a set `spaceId`. On a PATCH body that means "the
 * picker cleared its selection" and the array wins; on a stored snapshot it
 * means "written before the array column existed" and the mirror wins.
 * `Fact` has no array column at all, so every one of its audit rows takes
 * that branch. Reading the legacy shape as "targets nothing" would leave the row
 * scope-less, and so workspace-visible.
 *
 * The workspace-level zeroing is applied here rather than inherited, because
 * `storedScopeTargets` keeps the level for its callers to branch on (see
 * `scopesForTargets`). The backfill SQL in
 * `20260905180000_context_event_space_ids` spells the same two rules.
 *
 * `after` first, `before` as fallback. `after` is the entity's scope after the
 * action, which decides who may read that entity now; `before` is there for
 * shapes that only carry one (an archive recorded from the old row).
 *
 * A snapshot carrying a body must carry its scope. Shapes that carry neither
 * (`{ mergedFrom, conflictId }`, `{ status, type }`) land empty and stay
 * workspace-visible, which is correct because they hold no atom text.
 */
export function auditScopeTargets(
  before: Prisma.JsonValue | null | undefined,
  after: Prisma.JsonValue | null | undefined
): string[] {
  const snapshot = hasScope(after) ? after : hasScope(before) ? before : null;
  if (!snapshot) return [];
  if (snapshot.scopeLevel !== ContextScopeLevel.PROJECT) return [];

  return storedScopeTargets({
    scopeLevel: ContextScopeLevel.PROJECT,
    spaceId: typeof snapshot.spaceId === 'string' ? snapshot.spaceId : null,
    spaceIds: Array.isArray(snapshot.spaceIds)
      ? snapshot.spaceIds.filter((v): v is string => typeof v === 'string')
      : undefined,
  }).spaceIds;
}

/** A snapshot that answers the scope question at all - see `auditScopeTargets`. */
function hasScope(
  value: Prisma.JsonValue | null | undefined
): value is Prisma.JsonObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Prisma.JsonObject).scopeLevel === 'string'
  );
}

/**
 * The `OR` arms for *"audit rows this caller may see"*.
 *
 * The twin of `visibleScopeArms`, kept separate because that one must satisfy
 * three entity models while this one filters an event log whose scope is a
 * single array with no mirror column.
 *
 * An empty `readableSpaceIds` is meaningful, not a no-op. `hasSome: []` matches
 * nothing, so a caller reaching no Space keeps the workspace-scoped rows and
 * loses every Space-scoped one. Do not add a `length === 0` early return.
 *
 * No new index. The feed reads `@@index([workspaceId, occurredAt])` for its
 * ordering and filters on top; a GIN index on `spaceIds` cannot serve the
 * `isEmpty` arm and cannot order, so it would cost writes and buy nothing.
 */
export const readableEventArms = (
  readableSpaceIds: string[]
): Prisma.ContextEventWhereInput[] => [
  { spaceIds: { isEmpty: true } },
  { spaceIds: { hasSome: readableSpaceIds } },
];

export class ContextEventService extends BaseService {
  async append(
    input: AppendInput,
    tx?: ContextEventPrismaClient
  ): Promise<void> {
    const client = tx ?? this.prisma;
    try {
      await client.contextEvent.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          entityType: input.entityType,
          entityId: input.entityId,
          action: input.action,
          before: input.before ?? Prisma.DbNull,
          after: input.after ?? Prisma.DbNull,
          // See `auditScopeTargets`.
          spaceIds: auditScopeTargets(input.before, input.after),
        },
      });
    } catch (err) {
      if (!tx) {
        logger.warn('[ContextEventService] append failed (non-blocking)', {
          workspaceId: input.workspaceId,
          entityType: input.entityType,
          entityId: input.entityId,
          action: input.action,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      throw err;
    }
  }

  async list(input: ListInput): Promise<ListResult> {
    const take = Math.min(MAX_TAKE, Math.max(1, input.take ?? DEFAULT_TAKE));

    const events = await this.prisma.contextEvent.findMany({
      where: {
        workspaceId: input.workspaceId,
        // Space isolation. Applied in the `where` rather than
        // over the page, because post-filtering would make `take` and
        // `nextCursor` lie: a cursor that silently skips rows is how a feed
        // starts under-reporting and nobody notices.
        OR: readableEventArms(input.readableSpaceIds),
        ...(input.entityType ? { entityType: input.entityType } : {}),
        ...(input.entityId ? { entityId: input.entityId } : {}),
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        workspaceId: true,
        actorId: true,
        entityType: true,
        entityId: true,
        action: true,
        before: true,
        after: true,
        occurredAt: true,
      },
    });

    const hasMore = events.length > take;
    const trimmed = hasMore ? events.slice(0, take) : events;
    const nextCursor = hasMore ? trimmed[trimmed.length - 1].id : null;

    return { events: trimmed, nextCursor };
  }

  /**
   * A time window of the log, with the actor's name resolved and the total for
   * the window counted separately from the page.
   *
   * It feeds `recent_activity`. `team_knowledge` ranks by meaning, and "in the
   * last week" is not a meaning, so this log is the honest answer to "what did we
   * do recently": it is written inside the approval transaction
   * (`recommendation.service.ts`), so every row is something a human actually
   * settled, unlike the review queue.
   *
   * `total` is counted, not inferred from `events.length`: "40 changes this week,
   * here are 30" and "30 changes" are different sentences. Same rule as `list`'s
   * cursor and `ProposalQueue.total`.
   *
   * Reads on `@@index([workspaceId, occurredAt])`. Keep `since` in the where
   * clause: filtering a full fetch in memory would scan the whole workspace's
   * history to answer a question about one week.
   */
  async listRecent(input: {
    workspaceId: string;
    /**
     * See {@link ListInput.readableSpaceIds}. `listRecent` is the second door
     * onto this table: it feeds the agent's `recent_activity` tool, whose rows
     * render `after.body`, the same trimmed rule body the web feed shows.
     */
    readableSpaceIds: string[];
    since: Date;
    /** Omit for every action. Callers should be explicit; see `recent_activity`. */
    actions?: ContextAction[];
    take?: number;
  }): Promise<{ total: number; events: RecentContextEvent[] }> {
    const take = Math.min(MAX_TAKE, Math.max(1, input.take ?? DEFAULT_TAKE));
    const where = {
      workspaceId: input.workspaceId,
      OR: readableEventArms(input.readableSpaceIds),
      occurredAt: { gte: input.since },
      ...(input.actions?.length ? { action: { in: input.actions } } : {}),
    };

    const [total, events] = await Promise.all([
      this.prisma.contextEvent.count({ where }),
      this.prisma.contextEvent.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take,
        select: {
          id: true,
          entityType: true,
          entityId: true,
          action: true,
          after: true,
          occurredAt: true,
          // Resolved here rather than by the caller: an actor id is exactly the
          // kind of token the agent's own prompt forbids surfacing, so nothing
          // downstream should ever have to hold one to render a name.
          actor: { select: { name: true } },
        },
      }),
    ]);

    return { total, events };
  }
}

/** One row of {@link ContextEventService.listRecent} - actor resolved, id-free. */
interface RecentContextEvent {
  id: string;
  entityType: ContextEntityType;
  entityId: string;
  action: ContextAction;
  after: Prisma.JsonValue | null;
  occurredAt: Date;
  actor: { name: string | null };
}

// Convenience: trim a body string to a known cap so the audit log never
// stores a full rule body. Callers that pass body fragments through
// `before` / `after` should pre-trim with this helper.
export function trimBodyForAudit(
  body: string | null | undefined,
  max = 140
): string | null {
  if (!body) return null;
  if (body.length <= max) return body;
  return `${body.slice(0, max - 1)}…`;
}

// Per-entity audit-field shape helpers used by the entity controllers
// (convention / skill / Fact) for direct create / edit / archive
// mutations outside the recommendation flow.
//
// Each helper returns only the scalar columns the audit log should carry
// (status / scope / category-or-type / a trimmed body or name). The drawer
// History tab and the workspace Activity feed both read these shapes via the
// `summarizeAfter` helper in audit-activity.tsx (which looks for `body` first,
// then `name`).
//
// Fields are widened to `null` rather than `undefined` so prisma's JSON column
// does not drop them silently: the audit row is a complete snapshot of those
// scalars at the moment the action ran.

// Return type is `Prisma.JsonObject` so the helper output drops straight
// into `ContextEvent.before` / `.after` without a cast. Named interface
// types would lack the structural index signature Prisma's JsonValue
// expects and fail to assign.
export function auditFieldsConvention(c: {
  body: string;
  category: string;
  kind: string;
  status: string;
  scopeLevel: string;
  spaceId: string | null;
  /**
   * The target set, on the audit row.
   *
   * Without it the History tab is a fifth surface describing reach with one
   * value: a move from `[Frontend, Platform]` to `[Platform, Money]` would read
   * as *"spaceId: Frontend → Platform"*, which is not what happened to any
   * repo. Optional so `Fact`-shaped callers and legacy snapshots are
   * unaffected; `[]` and `undefined` are both rendered as "no set recorded".
   */
  spaceIds?: string[];
  // Owner + last-reviewed land on the audit shape so OWNER_CHANGE
  // rows have a concrete before/after for the History tab, and so EDIT rows
  // capture the stewardship snapshot of the moment.
  ownerId?: string | null;
  lastReviewedAt?: Date | null;
}): Prisma.JsonObject {
  return {
    body: trimBodyForAudit(c.body) ?? '',
    category: c.category,
    kind: c.kind,
    status: c.status,
    scopeLevel: c.scopeLevel,
    spaceId: c.spaceId,
    spaceIds: c.spaceIds ?? [],
    ownerId: c.ownerId ?? null,
    lastReviewedAt: c.lastReviewedAt ? c.lastReviewedAt.toISOString() : null,
  };
}

export function auditFieldsFact(m: {
  name: string;
  type: string;
  category: string;
  status: string;
  scopeLevel: string;
  spaceId: string | null;
  // See auditFieldsConvention.
  ownerId?: string | null;
  lastReviewedAt?: Date | null;
}): Prisma.JsonObject {
  return {
    name: m.name,
    type: m.type,
    category: m.category,
    status: m.status,
    scopeLevel: m.scopeLevel,
    spaceId: m.spaceId,
    ownerId: m.ownerId ?? null,
    lastReviewedAt: m.lastReviewedAt ? m.lastReviewedAt.toISOString() : null,
  };
}
