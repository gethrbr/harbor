/**
 * `/v1/knowledge` handlers: read the validated request, call the service,
 * answer in the contract's shapes. The route file validates every body and
 * query against `./contract.ts` before a handler runs.
 */
import type { RequestHandler, Response } from 'express';

import type { AuthRequest } from '@/lib/types/auth';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';

import type {
  AgentId,
  AppliedBody,
  DecisionBody,
  SkipBody,
  FindingStatus,
  ItemBulkBody,
  ItemCreateBody,
  ItemEditBody,
  ItemMoveBody,
  ItemRelocateBody,
  KnowledgeSnapshot,
  SkillCreateBody,
  SkillEditBody,
  SkillFileQuery,
  SkillMoveBody,
  SkillRemoveBody,
  PluginSettingBody,
  SkillSettingBody,
} from './contract';
import type { KnowledgeService } from './knowledge.service';

/** The query the read routes take; see `routes/knowledge.routes.ts`. */
export interface KnowledgeQuery {
  repoId?: string;
  status?: FindingStatus;
  agent?: AgentId;
}

function userOf(req: AuthRequest): string {
  const id = req.user?.id;
  if (!id) throw new AppError('Sign in to Harbor first.', 401);
  return id;
}

export interface KnowledgeHandlers {
  postSnapshot: RequestHandler;
  getItems: RequestHandler;
  getFindings: RequestHandler;
  postDecision: RequestHandler;
  postApplied: RequestHandler;
  postSkip: RequestHandler;
  getCost: RequestHandler;
  getMap: RequestHandler;
  getHistory: RequestHandler;
  getSummary: RequestHandler;
  getRanAgainstRules: RequestHandler;
  getSkills: RequestHandler;
  postSkillSetting: RequestHandler;
  postPluginSetting: RequestHandler;
  getSkillFile: RequestHandler;
  patchSkillFile: RequestHandler;
  postSkill: RequestHandler;
  postSkillRemove: RequestHandler;
  postSkillMove: RequestHandler;
  patchItem: RequestHandler;
  postItem: RequestHandler;
  deleteItem: RequestHandler;
  postItemMove: RequestHandler;
  postItemsBulk: RequestHandler;
  postItemsRelocate: RequestHandler;
  postEditApplied: RequestHandler;
  getWaitingEdits: RequestHandler;
  postUndo: RequestHandler;
}

export function knowledgeHandlers(
  service: KnowledgeService
): KnowledgeHandlers {
  return {
    postSnapshot: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.postSnapshot(userOf(req), req.body as KnowledgeSnapshot)
        );
      }
    ),

    /** A repo's items include the machine-wide ones (`repoId: null`). */
    getItems: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { repoId } = req.query as KnowledgeQuery;
        res.json(await service.items(userOf(req), repoId));
      }
    ),

    getFindings: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { repoId, status } = req.query as KnowledgeQuery;
        res.json(await service.findings(userOf(req), repoId, status));
      }
    ),

    /** Harbor-side changes are applied here; the file changes come back for the desktop app. */
    postDecision: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { optionId, itemIds } = req.body as DecisionBody;
        res.json(
          await service.decide(
            userOf(req),
            req.params.id ?? '',
            optionId,
            itemIds
          )
        );
      }
    ),

    postApplied: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.applied(
            userOf(req),
            req.params.id ?? '',
            req.body as AppliedBody
          )
        );
      }
    ),

    /** Skip (or its Undo): no file and no History, only the card's status. */
    postSkip: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { skipped } = req.body as SkipBody;
        res.json(await service.skip(userOf(req), req.params.id ?? '', skipped));
      }
    ),

    /** Defaults: the first agent found, the first repo measured for it. */
    getCost: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { agent, repoId } = req.query as KnowledgeQuery;
        res.json(await service.cost(userOf(req), agent, repoId));
      }
    ),

    getMap: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { repoId } = req.query as KnowledgeQuery;
        res.json(await service.map(userOf(req), repoId));
      }
    ),

    getHistory: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.history(userOf(req)));
      }
    ),

    /** First open's numbers; empty, not 404, before the first scan. */
    getSummary: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.summary(userOf(req)));
      }
    ),

    /** Commands agents ran though a rule forbids them, as guardrails to add. */
    getRanAgainstRules: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.ranAgainstRules(userOf(req)));
      }
    ),

    getSkills: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.skills(userOf(req)));
      }
    ),

    /** One Claude Code skill on or off; the setting comes back for the desktop app. */
    postSkillSetting: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.setSkill(userOf(req), req.body as SkillSettingBody)
        );
      }
    ),

    /** One Claude Code plugin on, off or default, for `harbor plugins`; the setting comes back to be written. */
    postPluginSetting: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.setPlugin(userOf(req), req.body as PluginSettingBody)
        );
      }
    ),

    getSkillFile: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { path } = req.query as unknown as SkillFileQuery;
        res.json(await service.skillFile(userOf(req), path));
      }
    ),

    /** A skill's SKILL.md, new text; the file-edit comes back for the desktop app. */
    patchSkillFile: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.editSkill(userOf(req), req.body as SkillEditBody)
        );
      }
    ),

    postSkill: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.createSkill(userOf(req), req.body as SkillCreateBody)
        );
      }
    ),

    postSkillRemove: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.removeSkill(userOf(req), req.body as SkillRemoveBody)
        );
      }
    ),

    postSkillMove: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.moveSkill(userOf(req), req.body as SkillMoveBody)
        );
      }
    ),

    /** A Harbor rule is edited here; a rule in a file comes back as a file-edit. */
    patchItem: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { text, alsoIds } = req.body as ItemEditBody;
        res.json(
          await service.editItem(
            userOf(req),
            req.params.id ?? '',
            text,
            alsoIds ?? []
          )
        );
      }
    ),

    postItem: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.createItem(userOf(req), req.body as ItemCreateBody)
        );
      }
    ),

    deleteItem: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.deleteItem(userOf(req), req.params.id ?? ''));
      }
    ),

    postItemMove: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        const { to } = req.body as ItemMoveBody;
        res.json(await service.moveItem(userOf(req), req.params.id ?? '', to));
      }
    ),

    postItemsBulk: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.bulkItems(userOf(req), req.body as ItemBulkBody)
        );
      }
    ),

    /** Give or move rules; the one decision the page and the CLI share. */
    postItemsRelocate: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.relocateItems(userOf(req), req.body as ItemRelocateBody)
        );
      }
    ),

    /** The app wrote (or could not write) a rule edit; on ok it goes into History. */
    getWaitingEdits: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.waitingEdits(userOf(req)));
      }
    ),

    postEditApplied: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(
          await service.editApplied(
            userOf(req),
            req.params.editId ?? '',
            req.body as AppliedBody
          )
        );
      }
    ),

    /** The Harbor side is undone here; the file side comes back for the app. */
    postUndo: asyncHandler(
      async (req: AuthRequest, res: Response): Promise<void> => {
        res.json(await service.undo(userOf(req), req.params.id ?? ''));
      }
    ),
  };
}
