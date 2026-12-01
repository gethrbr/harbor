import { KnowledgeSourceStatus, KnowledgeSourceType } from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { MAX_SOURCE_CONTENT_CHARS } from '@/lib/constants/knowledge-source';
import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import { serviceRegistry } from '@/services/service-registry';

/**
 * One place turns "where this was dropped" into a scope
 * and checks the caller may drop there. Both write paths go through it so they
 * cannot drift: before this the upload path set no scope at all while the paste
 * path set `spaceId` without `scopeLevel`, and the two failure modes looked
 * nothing alike from the outside.
 */
const resolveAuthorizedDropScope = async (
  req: AuthRequest,
  workspaceId: string,
  target: { spaceId?: string | null }
) => {
  const scope = await serviceRegistry
    .getKnowledgeSourceService()
    .resolveDropScope({
      workspaceId,
      spaceId: target.spaceId ?? null,
    });

  return scope;
};

export const listKnowledgeSources = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { status, spaceId } = req.query as {
        status?: KnowledgeSourceStatus;
        spaceId?: string;
      };

      // #91 (fourth pass): only the Spaces the caller can read, as the tree.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      const sources = await serviceRegistry
        .getKnowledgeSourceService()
        .list(workspaceId, readableSpaceIds, { status, spaceId });

      res.json({ success: true, data: sources });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.listKnowledgeSources - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getKnowledgeSource = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, sourceId } = req.params;

      const source = await serviceRegistry
        .getKnowledgeSourceService()
        .getById(sourceId, workspaceId);

      res.json({ success: true, data: source });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.getKnowledgeSource - sourceId: ${req.params.sourceId}`
      );
      throw error;
    }
  }
);

export const createKnowledgeSource = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;

      const scope = await resolveAuthorizedDropScope(req, workspaceId, {
        spaceId: req.body.spaceId,
      });

      const source = await serviceRegistry.getKnowledgeSourceService().create({
        name: req.body.name,
        sourceType: req.body.sourceType,
        content: req.body.content,
        url: req.body.url,
        tags: req.body.tags,
        scope,
        workspaceId,
        createdById: userId,
      });

      res.status(201).json({ success: true, data: source });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.createKnowledgeSource - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * "Every page under this address": one source per page of a docs site.
 * Same drop-scope check as a single source, once for the whole site.
 */
export const createKnowledgeSite = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const scope = await resolveAuthorizedDropScope(req, workspaceId, {
        spaceId: req.body.spaceId,
      });

      const site = await serviceRegistry
        .getKnowledgeSourceService()
        .createSite({
          url: req.body.url,
          tags: req.body.tags,
          scope,
          workspaceId,
          createdById: req.user!.id,
        });

      res.status(201).json({ success: true, data: site });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.createKnowledgeSite - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const uploadKnowledgeSource = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const file = req.file;

      if (!file) {
        throw new AppError('No file provided', 400);
      }

      // Scope + authorization BEFORE parsing: text extraction is the expensive
      // half of this handler and `create()` fires a billed LLM run right after
      // it. A caller who may not drop here should never reach either.
      const scope = await resolveAuthorizedDropScope(req, workspaceId, {
        spaceId: req.body.spaceId,
      });

      // Parse the uploaded file to plain text in-memory (multer memoryStorage).
      // Unsupported types / unreadable files surface as a 400 the dialog shows;
      // a full extraction line throws a 429 (`ExtractionBusyError`).
      const extraction = await serviceRegistry
        .getTextExtractionService()
        .extractTextFromBuffer(
          file.buffer,
          file.mimetype,
          file.originalname,
          workspaceId
        );

      if (!extraction.success || !extraction.text) {
        throw new AppError(
          extraction.error ?? 'Could not read any text from this file',
          400
        );
      }

      // The one silent truncation in the product. The paste path 400s above
      // the same ceiling; an upload is cut, because refusing a 60-page PDF is
      // worse than reading most of it. The user would believe the whole file is
      // searchable, so the row says it was cut, derived from this length on the
      // read path (`contentTruncatedAt`).
      const content = extraction.text.slice(0, MAX_SOURCE_CONTENT_CHARS);

      // Name defaults to the filename (without extension) when not provided.
      const providedName = (req.body.name as string | undefined)?.trim();
      const fallbackName = file.originalname.replace(/\.[^.]+$/, '').trim();
      const name = (providedName || fallbackName || file.originalname).slice(
        0,
        100
      );

      const tags = ((req.body.tags as string | undefined) ?? '')
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 10);

      // create() fires extraction (fire-and-forget) on the parsed content.
      const source = await serviceRegistry.getKnowledgeSourceService().create({
        name,
        sourceType: KnowledgeSourceType.FILE,
        content,
        fileName: file.originalname,
        mimeType: file.mimetype,
        fileSizeBytes: file.size,
        tags,
        scope,
        workspaceId,
        createdById: userId,
      });

      res.status(201).json({ success: true, data: source });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.uploadKnowledgeSource - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const updateKnowledgeSource = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, sourceId } = req.params;

      await serviceRegistry
        .getKnowledgeSourceService()
        .getById(sourceId, workspaceId);

      const source = await serviceRegistry
        .getKnowledgeSourceService()
        .update(sourceId, workspaceId, req.body);

      res.json({ success: true, data: source });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.updateKnowledgeSource - sourceId: ${req.params.sourceId}`
      );
      throw error;
    }
  }
);

export const archiveKnowledgeSource = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, sourceId } = req.params;

      await serviceRegistry
        .getKnowledgeSourceService()
        .getById(sourceId, workspaceId);

      const source = await serviceRegistry
        .getKnowledgeSourceService()
        .archive(sourceId, workspaceId);

      res.json({ success: true, data: source });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.archiveKnowledgeSource - sourceId: ${req.params.sourceId}`
      );
      throw error;
    }
  }
);

export const extractKnowledgeSource = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, sourceId } = req.params;

      await serviceRegistry
        .getKnowledgeSourceService()
        .getById(sourceId, workspaceId);

      const count = await serviceRegistry
        .getKnowledgeSourceService()
        .reSync(sourceId, workspaceId, req.user!.id);

      res.json({ success: true, data: { extractedCount: count } });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.extractKnowledgeSource - sourceId: ${req.params.sourceId}`
      );
      throw error;
    }
  }
);

/**
 * Everything `/knowledge` renders: the workspace
 * root, each readable space, its folders, and the docs + sources inside them.
 * Scoped per-caller, so the tree never shows a folder the caller would be 403'd
 * from dropping into.
 */
export const getKnowledgeTree = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const tree = await serviceRegistry
        .getKnowledgeSourceService()
        .getKnowledgeTree(workspaceId, req.user!.id);

      res.json({ success: true, data: tree });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.getKnowledgeTree - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getKnowledgeSourceStats = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const stats = await serviceRegistry
        .getKnowledgeSourceService()
        .getStats(workspaceId);

      res.json({ success: true, data: stats });
    } catch (error) {
      logError(
        error,
        `KnowledgeSourceController.getKnowledgeSourceStats - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
