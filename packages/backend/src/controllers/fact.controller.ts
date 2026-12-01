import {
  ContextAction,
  ContextEntityType,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  ContextScopeLevel,
  FactType,
} from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { scopeTouched } from '@/lib/authz/scope-targets';
import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { normalizeBulkRescope } from '@/lib/utils/scope-normalize';
import { asyncHandler } from '@/middleware/async-handler';
import { auditFieldsFact } from '@/services/context-event.service';
import { assertStatusPatchSkipsNoReview } from '@/services/review-skip-guard';
import { retireMemory } from '@/services/rule-write.service';
import { serviceRegistry } from '@/services/service-registry';

export const listFacts = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { status, type, category, source, spaceId, scopeLevel } =
        req.query as {
          status?: ConventionStatus;
          type?: FactType;
          category?: ConventionCategory;
          source?: ConventionSource;
          spaceId?: string;
          scopeLevel?: ContextScopeLevel;
        };

      // Space isolation; see `listConventions` for the shape.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const memories = await serviceRegistry
        .getFactService()
        .list(workspaceId, {
          status,
          type,
          category,
          source,
          spaceId,
          scopeLevel,
          readableSpaceIds,
        });

      res.json({ success: true, data: memories });
    } catch (error) {
      logError(
        error,
        `FactController.listFacts - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const createFact = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const scopeLevel: ContextScopeLevel =
        req.body.scopeLevel ?? ContextScopeLevel.WORKSPACE;
      const { spaceId } = req.body;

      const memory = await serviceRegistry.getFactService().create({
        name: req.body.name,
        description: req.body.description,
        content: req.body.content,
        type: req.body.type,
        category: req.body.category,
        workspaceId,
        createdById: userId,
        spaceId,
        scopeLevel,
        status: req.body.status,
      });

      // Fire-and-forget audit append.
      void serviceRegistry.getContextEventService().append({
        workspaceId,
        actorId: userId,
        entityType: ContextEntityType.FACT,
        entityId: memory.id,
        action: ContextAction.CREATE,
        after: auditFieldsFact(memory),
      });

      res.status(201).json({ success: true, data: memory });
    } catch (error) {
      logError(
        error,
        `FactController.createFact - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const updateFact = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, memoryId } = req.params;
      const userId = req.user!.id;

      const existing = await serviceRegistry
        .getFactService()
        .getById(memoryId, workspaceId);

      /**
       * ...and, when the scope is being changed, its destination too.
       *
       * `scopeTouched` fires on `spaceId` alone as well: `scopeLevel` is
       * optional, so `PATCH {"spaceId": "<other Space>"}` would otherwise
       * move the memory into a Space the caller holds nothing at. Conventions
       * and skills share the same predicate.
       *
       * The fallback is the stored level, not WORKSPACE: that is what the
       * service resolves the write against, and defaulting to WORKSPACE here
       * would ask a Space curator for workspace rights to edit inside their own
       * Space. See `readScopeTargets`.
       */
      if (scopeTouched(req.body)) {
      }

      // See convention.controller.updateConvention.
      const ownerIdRequested =
        'ownerId' in req.body
          ? (req.body.ownerId as string | null | undefined)
          : undefined;
      const ownerChanged =
        ownerIdRequested !== undefined &&
        (ownerIdRequested ?? null) !== (existing.ownerId ?? null);

      await assertStatusPatchSkipsNoReview(existing, req.body.status);

      const memory = await serviceRegistry
        .getFactService()
        .update(memoryId, workspaceId, req.body);

      void serviceRegistry.getContextEventService().append({
        workspaceId,
        actorId: userId,
        entityType: ContextEntityType.FACT,
        entityId: memory.id,
        action: ownerChanged ? ContextAction.OWNER_CHANGE : ContextAction.EDIT,
        before: auditFieldsFact(existing),
        after: auditFieldsFact(memory),
      });

      res.json({ success: true, data: memory });
    } catch (error) {
      logError(
        error,
        `FactController.updateFact - memoryId: ${req.params.memoryId}`
      );
      throw error;
    }
  }
);

export const archiveFact = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, memoryId } = req.params;

      // The check, the archive and the audit row are in `retireMemory`, which
      // `harbor_revoke_learning` calls too (#38a).
      const memory = await retireMemory(
        { workspaceId, userId: req.user!.id },
        memoryId
      );

      res.json({ success: true, data: memory });
    } catch (error) {
      logError(
        error,
        `FactController.archiveFact - memoryId: ${req.params.memoryId}`
      );
      throw error;
    }
  }
);

export const bulkUpdateFactStatus = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { ids, status } = req.body as {
        ids: string[];
        status: ConventionStatus;
      };

      const memories = await Promise.all(
        ids.map((id) =>
          serviceRegistry.getFactService().getById(id, workspaceId)
        )
      );

      const checkedScopes = new Set<string>();

      for (const mem of memories) {
        const scopeKey = `${mem.scopeLevel}:${mem.spaceId ?? ''}`;
        if (!checkedScopes.has(scopeKey)) {
          checkedScopes.add(scopeKey);
        }
      }

      const count = await serviceRegistry
        .getFactService()
        .bulkUpdateStatus(workspaceId, ids, status);

      const action =
        status === ConventionStatus.ARCHIVED
          ? ContextAction.ARCHIVE
          : ContextAction.EDIT;
      const contextEvent = serviceRegistry.getContextEventService();
      for (const existing of memories) {
        if (existing.status === status) continue;
        void contextEvent.append({
          workspaceId,
          actorId: userId,
          entityType: ContextEntityType.FACT,
          entityId: existing.id,
          action,
          before: auditFieldsFact(existing),
          after: auditFieldsFact({ ...existing, status }),
        });
      }

      res.json({ success: true, data: { updated: count } });
    } catch (error) {
      logError(
        error,
        `FactController.bulkUpdateFactStatus - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// Bulk re-scope. See convention.controller.bulkRescopeConventions
// for the contract notes (source + dest permission gating, RESCOPE-only on
// actual scope transitions).
export const bulkRescopeFacts = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { ids, scopeLevel, spaceId } = req.body as {
        ids: string[];
        scopeLevel: ContextScopeLevel;
        spaceId?: string | null;
      };

      const destScope = normalizeBulkRescope({
        scopeLevel,
        spaceId,
      });

      const memories = await Promise.all(
        ids.map((id) =>
          serviceRegistry.getFactService().getById(id, workspaceId)
        )
      );

      const checkedSourceScopes = new Set<string>();
      for (const mem of memories) {
        const scopeKey = `${mem.scopeLevel}:${mem.spaceId ?? ''}`;
        if (!checkedSourceScopes.has(scopeKey)) {
          checkedSourceScopes.add(scopeKey);
        }
      }

      const updated = await serviceRegistry
        .getFactService()
        .bulkRescope(workspaceId, ids, destScope);

      const contextEvent = serviceRegistry.getContextEventService();
      let rescoped = 0;
      for (const existing of memories) {
        const isTransition =
          existing.scopeLevel !== destScope.scopeLevel ||
          existing.spaceId !== destScope.spaceId;
        if (!isTransition) continue;
        rescoped++;
        void contextEvent.append({
          workspaceId,
          actorId: userId,
          entityType: ContextEntityType.FACT,
          entityId: existing.id,
          action: ContextAction.RESCOPE,
          before: auditFieldsFact(existing),
          after: auditFieldsFact({
            ...existing,
            scopeLevel: destScope.scopeLevel,
            spaceId: destScope.spaceId,
          }),
        });
      }

      res.json({ success: true, data: { updated, rescoped } });
    } catch (error) {
      logError(
        error,
        `FactController.bulkRescopeFacts - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
