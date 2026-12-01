import {
  ContextAction,
  ContextEntityType,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  ContextScopeLevel,
} from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import {
  isScopeTransition,
  readScopeTargets,
  storedScopeTargets,
} from '@/lib/authz/scope-targets';
import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { auditFieldsConvention } from '@/services/context-event.service';
import {
  createRule,
  markRuleReviewed,
  retireRule,
  updateRule,
} from '@/services/rule-write.service';
import { serviceRegistry } from '@/services/service-registry';

export const listConventions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { status, category, source, spaceId, scopeLevel, sourceId } =
        req.query as {
          status?: ConventionStatus;
          category?: ConventionCategory;
          source?: ConventionSource;
          spaceId?: string;
          scopeLevel?: ContextScopeLevel;
          sourceId?: string;
        };

      // Space isolation: a person sees only rules in Spaces they can read.
      // `visibleSpaceIds` cascades whoever manages the workspace, so it widens for
      // exactly the people the ladder says it should.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const conventions = await serviceRegistry
        .getConventionService()
        .list(workspaceId, {
          status,
          category,
          source,
          spaceId,
          scopeLevel,
          sourceId,
          readableSpaceIds,
        });

      res.json({ success: true, data: conventions });
    } catch (error) {
      logError(
        error,
        `ConventionController.listConventions - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getConvention = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, conventionId } = req.params;

      const convention = await serviceRegistry
        .getConventionService()
        .getById(conventionId, workspaceId);

      res.json({ success: true, data: convention });
    } catch (error) {
      logError(
        error,
        `ConventionController.getConvention - conventionId: ${req.params.conventionId}`
      );
      throw error;
    }
  }
);

export const createConvention = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;

      // The audit append lives in `rule-write.service` with the write, not
      // here, because the in-app agent writes rules too.
      const convention = await createRule(
        { workspaceId, userId },
        {
          body: req.body.body,
          category: req.body.category,
          // Reach is a set, and the check is per target.
          scope: readScopeTargets(req.body),
          status: req.body.status,
        }
      );

      res.status(201).json({ success: true, data: convention });
    } catch (error) {
      logError(
        error,
        `ConventionController.createConvention - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const updateConvention = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, conventionId } = req.params;
      const userId = req.user!.id;

      // Both manage checks (current targets, and the new ones when the patch
      // moves the rule) and the OWNER_CHANGE-vs-EDIT audit row are in
      // `rule-write.service` - the agent's `update_rule` runs the same ones.
      const convention = await updateRule(
        { workspaceId, userId },
        conventionId,
        req.body
      );

      res.json({ success: true, data: convention });
    } catch (error) {
      logError(
        error,
        `ConventionController.updateConvention - conventionId: ${req.params.conventionId}`
      );
      throw error;
    }
  }
);

export const archiveConvention = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, conventionId } = req.params;
      const userId = req.user!.id;

      // `retireRule` checks the manage permission on every stored target, as
      // the update path does, so a rule serving three Spaces cannot be retired
      // by someone who manages only one of them.
      const convention = await retireRule(
        { workspaceId, userId },
        conventionId,
        // `null` - the library shows the rule on screen next to the button that
        // archives it, so there is nothing for a text check to add. The agent
        // passes the rule it quoted, because an id read out of a search result
        // is all it has.
        null
      );

      res.json({ success: true, data: convention });
    } catch (error) {
      logError(
        error,
        `ConventionController.archiveConvention - conventionId: ${req.params.conventionId}`
      );
      throw error;
    }
  }
);

/**
 * A person vouches for a live rule an agent recorded. The
 * check and the audit row are in `markRuleReviewed`.
 */
export const markConventionReviewed = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, conventionId } = req.params;
      const convention = await markRuleReviewed(
        { workspaceId, userId: req.user!.id },
        conventionId
      );
      res.json({ success: true, data: convention });
    } catch (error) {
      logError(
        error,
        `ConventionController.markConventionReviewed - conventionId: ${req.params.conventionId}`
      );
      throw error;
    }
  }
);

export const bulkUpdateConventionStatus = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { ids, status } = req.body as {
        ids: string[];
        status: ConventionStatus;
      };

      const conventions = await Promise.all(
        ids.map((id) =>
          serviceRegistry.getConventionService().getById(id, workspaceId)
        )
      );

      const checkedScopes = new Set<string>();

      for (const conv of conventions) {
        const scopeKey = `${conv.scopeLevel}:${conv.spaceId ?? ''}`;
        if (!checkedScopes.has(scopeKey)) {
          checkedScopes.add(scopeKey);
        }
      }

      const count = await serviceRegistry
        .getConventionService()
        .bulkUpdateStatus(workspaceId, ids, status);

      // Per-row audit row - status-only diff is enough; the bulk path
      // can't change scope/body so before/after on the other scalars
      // would be identical noise. ARCHIVE vs EDIT chosen by target.
      const action =
        status === ConventionStatus.ARCHIVED
          ? ContextAction.ARCHIVE
          : ContextAction.EDIT;
      const contextEvent = serviceRegistry.getContextEventService();
      for (const existing of conventions) {
        if (existing.status === status) continue;
        void contextEvent.append({
          workspaceId,
          actorId: userId,
          entityType: ContextEntityType.CONVENTION,
          entityId: existing.id,
          action,
          before: auditFieldsConvention(existing),
          after: auditFieldsConvention({ ...existing, status }),
        });
      }

      res.json({ success: true, data: { updated: count } });
    } catch (error) {
      logError(
        error,
        `ConventionController.bulkUpdateConventionStatus - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// Bulk re-scope across selected library rows. The user needs manage permission
// on both the source scope (to move rows out) and the destination scope (to
// place rows there). The destination is checked once for the whole bulk; each
// source scope is checked once via the dedup Set. One RESCOPE audit row is
// written per row whose (scopeLevel, spaceId) actually changes; rows already
// at the target scope are no-ops and do not pollute the History tab.
export const bulkRescopeConventions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { ids } = req.body as { ids: string[] };

      // The scope dialog writes through here, and the destination is a SET.
      const destScope = readScopeTargets(req.body);

      const conventions = await Promise.all(
        ids.map((id) =>
          serviceRegistry.getConventionService().getById(id, workspaceId)
        )
      );

      // Source scopes, deduped. Keyed by the whole SET: two rules can share
      // `spaceId` and still sit in different Spaces once reach is plural, so a
      // key built from the mirror column would skip a check it owes.
      const checkedSourceScopes = new Set<string>();
      for (const conv of conventions) {
        const source = storedScopeTargets(conv);
        const scopeKey = `${source.scopeLevel}:${[...source.spaceIds].sort().join(',')}`;
        if (checkedSourceScopes.has(scopeKey)) continue;
        checkedSourceScopes.add(scopeKey);
      }

      const updated = await serviceRegistry
        .getConventionService()
        .bulkRescope(workspaceId, ids, destScope);

      const contextEvent = serviceRegistry.getContextEventService();
      let rescoped = 0;
      for (const existing of conventions) {
        // A transition is a change of the target SET, order-insensitively - see
        // `isScopeTransition`.
        if (!isScopeTransition(storedScopeTargets(existing), destScope))
          continue;
        rescoped++;
        void contextEvent.append({
          workspaceId,
          actorId: userId,
          entityType: ContextEntityType.CONVENTION,
          entityId: existing.id,
          action: ContextAction.RESCOPE,
          before: auditFieldsConvention(existing),
          after: auditFieldsConvention({
            ...existing,
            scopeLevel: destScope.scopeLevel,
            spaceId: destScope.spaceIds[0] ?? null,
            spaceIds: destScope.spaceIds,
          }),
        });
      }

      res.json({ success: true, data: { updated, rescoped } });
    } catch (error) {
      logError(
        error,
        `ConventionController.bulkRescopeConventions - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getConventionStats = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const stats = await serviceRegistry
        .getConventionService()
        .getStats(workspaceId, readableSpaceIds);

      res.json({ success: true, data: stats });
    } catch (error) {
      logError(
        error,
        `ConventionController.getConventionStats - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
