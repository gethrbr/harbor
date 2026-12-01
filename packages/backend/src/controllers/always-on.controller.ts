import {
  ContextAction,
  ContextEntityType,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  LearningKind,
} from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { auditFieldsConvention } from '@/services/context-event.service';
import { serviceRegistry } from '@/services/service-registry';

/**
 * Always-on rules ("standing directives"): rules that inject on every
 * in-scope session (CLI, Codex) and bypass the relevance floor.
 */

export const listAlwaysOnRules = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      // Space isolation, same as the Rules library.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const rules = await serviceRegistry
        .getConventionService()
        .listAlwaysOn(workspaceId, readableSpaceIds);

      res.json({ success: true, data: rules });
    } catch (error) {
      logError(
        error,
        `AlwaysOnController.listAlwaysOnRules - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const createAlwaysOnRule = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { body, category } = req.body as {
        body: string;
        category?: ConventionCategory;
        scopeLevel?: ContextScopeLevel;
        spaceId?: string;
      };
      // A standing directive is workflow guidance by default ("run typecheck
      // before ending"); the caller can override for a more specific bucket.
      const ruleCategory = category ?? ConventionCategory.WORKFLOW;

      const scopeLevel = req.body.scopeLevel ?? ContextScopeLevel.WORKSPACE;
      let spaceId: string | undefined = req.body.spaceId;

      if (scopeLevel === ContextScopeLevel.WORKSPACE) {
        spaceId = undefined;
      }

      const convention = await serviceRegistry.getConventionService().create({
        body,
        category: ruleCategory,
        workspaceId,
        createdById: userId,
        ownerId: userId,
        scopeLevel,
        spaceId: spaceId ?? null,
        kind: LearningKind.CONVENTION,
        alwaysInject: true,
        status: ConventionStatus.ACTIVE,
      });

      void serviceRegistry.getContextEventService().append({
        workspaceId,
        actorId: userId,
        entityType: ContextEntityType.CONVENTION,
        entityId: convention.id,
        action: ContextAction.CREATE,
        after: auditFieldsConvention(convention),
      });

      res.status(201).json({ success: true, data: convention });
    } catch (error) {
      logError(
        error,
        `AlwaysOnController.createAlwaysOnRule - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const deleteAlwaysOnRule = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, ruleId } = req.params;
      const userId = req.user!.id;

      const existing = await serviceRegistry
        .getConventionService()
        .getAlwaysOnById(ruleId, workspaceId);

      // Archive (not hard-delete) → the KG hook revokes the atom so it stops
      // injecting, and the audit trail is preserved.
      const archived = await serviceRegistry
        .getConventionService()
        .archive(ruleId, workspaceId);

      void serviceRegistry.getContextEventService().append({
        workspaceId,
        actorId: userId,
        entityType: ContextEntityType.CONVENTION,
        entityId: archived.id,
        action: ContextAction.ARCHIVE,
        before: auditFieldsConvention(existing),
        after: auditFieldsConvention(archived),
      });

      res.json({ success: true, data: archived });
    } catch (error) {
      logError(
        error,
        `AlwaysOnController.deleteAlwaysOnRule - ruleId: ${req.params.ruleId}`
      );
      throw error;
    }
  }
);
