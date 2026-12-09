import { Router } from 'express';
import { z } from 'zod';

import {
  agentIdSchema,
  appliedBodySchema,
  decisionBodySchema,
  skipBodySchema,
  findingStatusSchema,
  itemBulkBodySchema,
  itemCreateBodySchema,
  itemEditBodySchema,
  itemMoveBodySchema,
  itemRelocateBodySchema,
  knowledgeSnapshotSchema,
  skillCreateBodySchema,
  skillEditBodySchema,
  skillFileQuerySchema,
  skillMoveBodySchema,
  skillRemoveBodySchema,
  pluginSettingBodySchema,
  skillSettingBodySchema,
} from '@/knowledge/contract';
import { prismaHarborPort } from '@/knowledge/harbor-port';
import { knowledgeHandlers } from '@/knowledge/knowledge.controller';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import { validateSchema } from '@/lib/validations/validate-schema';

const querySchema = z.object({
  repoId: z.string().min(1).max(200).optional(),
  status: findingStatusSchema.optional(),
  agent: agentIdSchema.optional(),
});

/** A finding's, an item's or a History entry's id. */
const idParamsSchema = z.object({ id: z.string().min(1).max(200) });
const editParamsSchema = z.object({ editId: z.string().min(1).max(200) });

/**
 * The knowledge manager's API: what the agents on this Mac know, what needs
 * a decision, and what Harbor changed. The contract is
 * `knowledge/contract.ts`. Mounted behind the same auth as the other local
 * routes. `service` is swapped only by tests.
 *
 * `POST /snapshot` takes a body far past the usual entry limit; see
 * `ROUTE_JSON_LIMITS` in `lib/utils/json-entry-limit.ts`.
 */
export function createKnowledgeRouter(
  service: KnowledgeService = new KnowledgeService(prismaHarborPort)
): Router {
  const handlers = knowledgeHandlers(service);
  const router = Router();
  router.post(
    '/snapshot',
    validateSchema(knowledgeSnapshotSchema, 'body'),
    handlers.postSnapshot
  );
  router.get('/items', validateSchema(querySchema, 'query'), handlers.getItems);
  router.get(
    '/findings',
    validateSchema(querySchema, 'query'),
    handlers.getFindings
  );
  router.post(
    '/findings/:id/decision',
    validateSchema(idParamsSchema, 'params'),
    validateSchema(decisionBodySchema, 'body'),
    handlers.postDecision
  );
  router.post(
    '/findings/:id/applied',
    validateSchema(idParamsSchema, 'params'),
    validateSchema(appliedBodySchema, 'body'),
    handlers.postApplied
  );
  router.post(
    '/findings/:id/skip',
    validateSchema(idParamsSchema, 'params'),
    validateSchema(skipBodySchema, 'body'),
    handlers.postSkip
  );
  router.get('/cost', validateSchema(querySchema, 'query'), handlers.getCost);
  router.get('/map', validateSchema(querySchema, 'query'), handlers.getMap);
  router.get(
    '/history',
    validateSchema(querySchema, 'query'),
    handlers.getHistory
  );
  router.patch(
    '/items/:id',
    validateSchema(idParamsSchema, 'params'),
    validateSchema(itemEditBodySchema, 'body'),
    handlers.patchItem
  );
  // Before `/items/:id/...`, so "bulk" and "relocate" are never read as ids.
  router.post(
    '/items/bulk',
    validateSchema(itemBulkBodySchema, 'body'),
    handlers.postItemsBulk
  );
  router.post(
    '/items/relocate',
    validateSchema(itemRelocateBodySchema, 'body'),
    handlers.postItemsRelocate
  );
  router.post(
    '/items',
    validateSchema(itemCreateBodySchema, 'body'),
    handlers.postItem
  );
  router.delete(
    '/items/:id',
    validateSchema(idParamsSchema, 'params'),
    handlers.deleteItem
  );
  router.post(
    '/items/:id/move',
    validateSchema(idParamsSchema, 'params'),
    validateSchema(itemMoveBodySchema, 'body'),
    handlers.postItemMove
  );
  router.get('/items/edits/waiting', handlers.getWaitingEdits);
  router.post(
    '/items/edits/:editId/applied',
    validateSchema(editParamsSchema, 'params'),
    validateSchema(appliedBodySchema, 'body'),
    handlers.postEditApplied
  );
  router.post(
    '/history/:id/undo',
    validateSchema(idParamsSchema, 'params'),
    handlers.postUndo
  );
  router.get('/summary', handlers.getSummary);
  router.get('/ran-against-rules', handlers.getRanAgainstRules);
  router.get('/skills', handlers.getSkills);
  router.post(
    '/skills/setting',
    validateSchema(skillSettingBodySchema, 'body'),
    handlers.postSkillSetting
  );
  router.post(
    '/plugins/setting',
    validateSchema(pluginSettingBodySchema, 'body'),
    handlers.postPluginSetting
  );
  router.get(
    '/skills/file',
    validateSchema(skillFileQuerySchema, 'query'),
    handlers.getSkillFile
  );
  router.patch(
    '/skills/file',
    validateSchema(skillEditBodySchema, 'body'),
    handlers.patchSkillFile
  );
  router.post(
    '/skills',
    validateSchema(skillCreateBodySchema, 'body'),
    handlers.postSkill
  );
  router.post(
    '/skills/remove',
    validateSchema(skillRemoveBodySchema, 'body'),
    handlers.postSkillRemove
  );
  router.post(
    '/skills/move',
    validateSchema(skillMoveBodySchema, 'body'),
    handlers.postSkillMove
  );
  return router;
}

export default createKnowledgeRouter();
