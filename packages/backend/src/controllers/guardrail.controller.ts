import {
  GuardrailMode,
  GuardrailOrigin,
  ContextScopeLevel,
  Prisma,
} from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import {
  APPROVED_LIST_TITLE,
  approvedServerError,
  FIRES_READ,
  isApprovedList,
  MCP_APPROVED_ID,
  offListServers,
  type OffListServer,
} from '@/lib/guardrails/approved-servers';
import { libraryEntries } from '@/lib/guardrails/catalog';
import { commandMatcher } from '@/lib/guardrails/command-matcher';
import type { RepoGuardrailFacts } from '@/lib/guardrails/suggestions';
import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import {
  wantsSpaceRules,
  type DraftGuardrailIntentInput,
} from '@/lib/validations/guardrail.validation';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import type {
  GuardrailService,
  IncomingDispute,
  IncomingDryRun,
  IncomingFire,
} from '@/services/guardrail.service';
import { serviceRegistry } from '@/services/service-registry';

export const listGuardrails = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { mode, spaceId, conventionId } = req.query as {
        mode?: GuardrailMode;
        spaceId?: string;
        conventionId?: string;
      };

      // Space isolation: only rules from Spaces the caller can read.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const guardrails = await serviceRegistry
        .getGuardrailService()
        .list(workspaceId, {
          mode,
          spaceId,
          conventionId,
          readableSpaceIds,
        });

      res.json({ success: true, data: guardrails });
    } catch (error) {
      logError(
        error,
        `GuardrailController.listGuardrails - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getGuardrail = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, guardrailId } = req.params;

      const guardrail = await serviceRegistry
        .getGuardrailService()
        .getById(guardrailId, workspaceId);

      res.json({ success: true, data: guardrail });
    } catch (error) {
      logError(
        error,
        `GuardrailController.getGuardrail - guardrailId: ${req.params.guardrailId}`
      );
      throw error;
    }
  }
);

/**
 * "Enforce this": the matcher one rule describes, or `unbindable`. Writes
 * nothing; the curator saves what they keep through `createGuardrail`.
 */
export const draftGuardrail = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { conventionId } = req.body as { conventionId: string };

      const draft = await serviceRegistry
        .getGuardrailService()
        .draftFromConvention({
          workspaceId,
          userId: req.user!.id,
          conventionId,
        });

      res.json({ success: true, data: draft });
    } catch (error) {
      logError(
        error,
        `GuardrailController.draftGuardrail - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * Guard rules from a sentence: the guardrails one sentence asks for. Writes
 * nothing; the curator saves the ones they keep through `createGuardrail`.
 */
export const draftGuardrailsFromIntent = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { intent, refine } = req.body as DraftGuardrailIntentInput;

      const draft = await serviceRegistry
        .getGuardrailService()
        .draftFromIntent({ workspaceId, intent, refine });

      res.json({ success: true, data: draft });
    } catch (error) {
      logError(
        error,
        `GuardrailController.draftGuardrailsFromIntent - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const createGuardrail = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { command, matcher, ...body } = req.body as {
        title: string;
        matcher?: Prisma.InputJsonObject;
        /** A typed command in place of `matcher`: `git push --force`. */
        command?: string;
        origin: GuardrailOrigin;
        scopeLevel?: ContextScopeLevel;
        spaceId?: string | null;
        conventionId?: string | null;
        evidence?: Prisma.InputJsonObject | null;
        remedy?: Prisma.InputJsonObject | null;
      };

      const guardrail = await serviceRegistry
        .getGuardrailService()
        .create(workspaceId, req.user!.id, {
          ...body,
          matcher:
            command === undefined
              ? (matcher as Prisma.InputJsonObject)
              : commandMatcher(command),
        });

      res.status(201).json({ success: true, data: guardrail });
    } catch (error) {
      logError(
        error,
        `GuardrailController.createGuardrail - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const promoteGuardrail = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, guardrailId } = req.params;
      const { mode } = req.body as { mode: GuardrailMode };

      // The promoter's readable Spaces, because the gate now counts real
      // fires and that count must be the one on their own page. Same resolver
      // the list, the stats and the sync set use.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const guardrail = await serviceRegistry
        .getGuardrailService()
        .promote(
          guardrailId,
          workspaceId,
          req.user!.id,
          mode,
          readableSpaceIds
        );

      res.json({ success: true, data: guardrail });
    } catch (error) {
      logError(
        error,
        `GuardrailController.promoteGuardrail - guardrailId: ${req.params.guardrailId}`
      );
      throw error;
    }
  }
);

/**
 * The enforcing set this machine has to carry. A machine that scopes by
 * Space also gets `repoSpaces`, the map its hook reads a repo's Space from.
 */
export const getSyncSet = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const service = serviceRegistry.getGuardrailService();
      const spaces = wantsSpaceRules(req.query);
      const guardrails = await service.syncSet(workspaceId, readableSpaceIds, {
        spaces,
      });

      res.json({
        success: true,
        data: guardrails,
        ...(spaces
          ? {
              repoSpaces: await service.repoSpaces(
                workspaceId,
                readableSpaceIds
              ),
            }
          : {}),
      });
    } catch (error) {
      logError(
        error,
        `GuardrailController.getSyncSet - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const listFires = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { candidateKey, since, limit } = req.query as {
        candidateKey?: string;
        since?: string;
        limit?: number;
      };

      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const fires = await serviceRegistry
        .getGuardrailService()
        .listFires(workspaceId, {
          candidateKey,
          since: since ? new Date(since) : undefined,
          limit,
          readableSpaceIds,
        });

      res.json({ success: true, data: fires });
    } catch (error) {
      logError(
        error,
        `GuardrailController.listFires - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getGuardrailStats = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { since } = req.query as { since?: string };

      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const stats = await serviceRegistry
        .getGuardrailService()
        .stats(
          workspaceId,
          readableSpaceIds,
          since ? new Date(since) : undefined
        );

      res.json({ success: true, data: stats });
    } catch (error) {
      logError(
        error,
        `GuardrailController.getGuardrailStats - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/** The drain leg. At-least-once, so the service dedups rather than trusting the client. */
export const ingestFires = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const body = req.body as {
        originUrl?: string | null;
        fires: Array<Omit<IncomingFire, 'firedAt'> & { firedAt: string }>;
      };

      // The machine says which REPO; the server decides which
      // Space. See `GuardrailService.ingestFires`.
      const result = await serviceRegistry.getGuardrailService().ingestFires(
        workspaceId,
        req.user!.id,
        body.originUrl ?? null,
        body.fires.map((fire) => ({ ...fire, firedAt: new Date(fire.firedAt) }))
      );

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `GuardrailController.ingestFires - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * `harbor dispute`. Files the dispute; it is counted on the rule's row.
 */
export const createDispute = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const body = req.body as IncomingDispute;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      const { dispute, rule } = await serviceRegistry
        .getGuardrailService()
        .createDispute(workspaceId, req.user!.id, readableSpaceIds, body);

      const notified = 0;

      res.status(201).json({
        success: true,
        data: { id: dispute.id, guardrailId: rule.id, notified },
      });
    } catch (error) {
      logError(
        error,
        `GuardrailController.createDispute - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/** `harbor guardrail test --share`. Two integers and a window. */
export const shareDryRun = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      const row = await serviceRegistry
        .getGuardrailService()
        .shareDryRun(
          workspaceId,
          req.user!.id,
          readableSpaceIds,
          req.body as IncomingDryRun
        );
      res.status(201).json({ success: true, data: { id: row.id } });
    } catch (error) {
      logError(
        error,
        `GuardrailController.shareDryRun - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const updateGuardrail = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, guardrailId } = req.params;
      const { command, ...body } = req.body as {
        title?: string;
        matcher?: Prisma.InputJsonObject;
        /** A typed command in place of `matcher`; the rule keeps its own id. */
        command?: string;
        remedy?: Prisma.InputJsonObject | null;
        conventionId?: string | null;
      };
      const guardrails = serviceRegistry.getGuardrailService();
      if (command !== undefined) {
        const existing = await guardrails.getById(guardrailId, workspaceId);
        const key = (existing.matcher as { id?: unknown } | null)?.id;
        if (isApprovedList(existing.matcher)) {
          throw new AppError(
            'This is the approved MCP servers list. Allow or remove a server instead of typing a command.',
            400
          );
        }
        body.matcher = commandMatcher(
          command,
          typeof key === 'string' ? key : undefined
        );
      }

      const guardrail = await guardrails.update(guardrailId, workspaceId, body);

      res.json({ success: true, data: guardrail });
    } catch (error) {
      logError(
        error,
        `GuardrailController.updateGuardrail - guardrailId: ${req.params.guardrailId}`
      );
      throw error;
    }
  }
);

export const deleteGuardrail = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, guardrailId } = req.params;

      await serviceRegistry
        .getGuardrailService()
        .remove(guardrailId, workspaceId);

      res.json({ success: true, data: { id: guardrailId } });
    } catch (error) {
      logError(
        error,
        `GuardrailController.deleteGuardrail - guardrailId: ${req.params.guardrailId}`
      );
      throw error;
    }
  }
);

/**
 * Every ready-made guardrail, whatever the repos use. The page marks which
 * are on from the guardrails it already has, so this carries no workspace data.
 */
export const listLibrary = asyncHandler(
  async (_req: AuthRequest, res: Response) => {
    res.json({ success: true, data: { entries: libraryEntries() } });
  }
);

/**
 * Suggested guardrails from the workspace's own rules, repos and deny lists.
 * `GuardrailSuggestionService` for where each one comes from.
 */
export const listSuggestions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const list = await serviceRegistry
        .getGuardrailSuggestionService()
        .list(workspaceId, readableSpaceIds);

      res.json({ success: true, data: list });
    } catch (error) {
      logError(
        error,
        `GuardrailController.listSuggestions - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/** Ask the drafter about the next few rules nobody has asked it about yet. */
export const draftSuggestions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const result = await serviceRegistry
        .getGuardrailSuggestionService()
        .draftPending(workspaceId, readableSpaceIds);

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `GuardrailController.draftSuggestions - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/** "Stop it": each suggestion, or library entry, becomes a guardrail that blocks. */
export const acceptSuggestions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { keys } = req.body as { keys: string[] };
      const userId = req.user!.id;
      const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);

      const result = await serviceRegistry
        .getGuardrailSuggestionService()
        .accept(workspaceId, userId, readableSpaceIds, keys);

      res.status(201).json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `GuardrailController.acceptSuggestions - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/** "Not for us": stop offering it, and file the reason into Review when there is one. */
export const dismissSuggestion = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { key, note } = req.body as { key: string; note?: string | null };
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const result = await serviceRegistry
        .getGuardrailSuggestionService()
        .dismiss(
          workspaceId,
          req.user!.id,
          readableSpaceIds,
          key,
          note ?? null
        );

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `GuardrailController.dismissSuggestion - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/** The CLI's scan of one repo: the tools it uses, its scripts, its deny list. */
export const saveRepoFacts = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { originUrl, facts } = req.body as {
        originUrl: string;
        facts: RepoGuardrailFacts;
      };

      const result = await serviceRegistry
        .getGuardrailSuggestionService()
        .saveRepoFacts(workspaceId, originUrl, facts);

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `GuardrailController.saveRepoFacts - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

type GuardrailRow = Awaited<ReturnType<GuardrailService['list']>>[number];

/** What both approved-servers routes answer. */
interface ApprovedServersView {
  /** The list's row; null before the workspace allows its first server. */
  guardrail: GuardrailRow | null;
  servers: string[];
  offList: OffListServer[];
}

/** The workspace's approved-servers list, and what its fires say ran without being on it. */
async function approvedServersView(
  workspaceId: string,
  readableSpaceIds: string[]
): Promise<ApprovedServersView> {
  const guardrails = serviceRegistry.getGuardrailService();
  const rows = await guardrails.list(workspaceId, { readableSpaceIds });
  const guardrail = rows.find((row) => isApprovedList(row.matcher)) ?? null;
  if (!guardrail || !isApprovedList(guardrail.matcher)) {
    return { guardrail: null, servers: [], offList: [] };
  }
  const servers = guardrail.matcher.mcpApproved;
  const fires = await guardrails.listFires(workspaceId, {
    candidateKey: guardrail.matcher.id,
    limit: FIRES_READ,
    readableSpaceIds,
  });
  return { guardrail, servers, offList: offListServers(fires, servers) };
}

/** The approved MCP servers list, with the servers its fires say ran off it. */
export const getApprovedServers = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      res.json({
        success: true,
        data: await approvedServersView(workspaceId, readableSpaceIds),
      });
    } catch (error) {
      logError(
        error,
        `GuardrailController.getApprovedServers - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * Allow one server, or take one off the list. The first server allowed makes
 * the list, in Observe like every new rule; the page's switch and
 * `harbor guardrails servers block` move it up through the mode route.
 */
export const editApprovedServers = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { add, remove } = req.body as { add?: string; remove?: string };
      const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);
      const { guardrail, servers } = await approvedServersView(
        workspaceId,
        readableSpaceIds
      );

      let next: string[];
      if (add !== undefined) {
        const refused = approvedServerError(add, servers);
        if (refused !== null) throw new AppError(refused, 400);
        next = [...servers, add];
      } else {
        const gone = servers.filter(
          (entry) => entry.toLowerCase() !== (remove ?? '').toLowerCase()
        );
        if (gone.length === servers.length) {
          throw new AppError(
            `${remove ?? ''} is not on the approved servers list.`,
            404
          );
        }
        next = gone;
      }

      const guardrails = serviceRegistry.getGuardrailService();
      const key =
        guardrail && isApprovedList(guardrail.matcher)
          ? guardrail.matcher.id
          : MCP_APPROVED_ID;
      const matcher = { id: key, mcpApproved: next };
      if (guardrail) {
        await guardrails.update(guardrail.id, workspaceId, { matcher });
      } else {
        await guardrails.create(workspaceId, userId, {
          title: APPROVED_LIST_TITLE,
          matcher,
          origin: GuardrailOrigin.AUTHORED,
        });
      }

      res.json({
        success: true,
        data: await approvedServersView(workspaceId, readableSpaceIds),
      });
    } catch (error) {
      logError(
        error,
        `GuardrailController.editApprovedServers - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
