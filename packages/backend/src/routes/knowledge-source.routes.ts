import { Router } from 'express';
import multer from 'multer';

import {
  archiveKnowledgeSource,
  createKnowledgeSite,
  createKnowledgeSource,
  extractKnowledgeSource,
  getKnowledgeSource,
  getKnowledgeSourceStats,
  getKnowledgeTree,
  listKnowledgeSources,
  updateKnowledgeSource,
  uploadKnowledgeSource,
} from '@/controllers/knowledge-source.controller';
import {
  createKnowledgeSiteSchema,
  createKnowledgeSourceSchema,
  listKnowledgeSourcesQuerySchema,
  sourceIdParamsSchema,
  updateKnowledgeSourceSchema,
  uploadKnowledgeSourceBodySchema,
  workspaceParamsSchema,
} from '@/lib/validations/knowledge-source.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { AppError } from '@/middleware/error-handler';
import { knowledgeSourceWriteLimiter } from '@/middleware/knowledge-source-rate-limit';

/** The documents a brain is built from: upload, edit, archive, re-extract. */
const router = Router({ mergeParams: true });

// Doc-like formats a knowledge source is built from. Extension is the primary
// signal (browser MIME types for markdown/.mdc are unreliable); the extractor
// re-checks and rejects anything it can't read.
const ALLOWED_UPLOAD_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.mdc',
  '.csv',
  '.pdf',
  '.docx',
];

const sourceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    const lower = file.originalname.toLowerCase();
    if (ALLOWED_UPLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      cb(null, true);
    } else {
      cb(
        new AppError(
          'Unsupported file type. Upload a .md, .txt, .csv, .pdf, or .docx file.',
          400
        )
      );
    }
  },
});

router.get(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(listKnowledgeSourcesQuerySchema, 'query'),
  listKnowledgeSources
);

router.post(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(createKnowledgeSourceSchema, 'body'),
  knowledgeSourceWriteLimiter,
  createKnowledgeSource
);

// Upload a real file (PDF/DOCX/MD/TXT/CSV) - parsed to text server-side, then
// registered as a FILE source. Auth is checked before multer parses the upload.
router.post(
  '/upload',
  validateSchema(workspaceParamsSchema, 'params'),
  knowledgeSourceWriteLimiter,
  sourceUpload.single('file'),
  validateSchema(uploadKnowledgeSourceBodySchema, 'body'),
  uploadKnowledgeSource
);

// "Every page under this address": reads the site's pages and adds one source
// per page. One request, so one write against the limiter; the pages count
// against the workspace's hourly page budget (#111, `site-page-budget.ts`).
router.post(
  '/site',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(createKnowledgeSiteSchema, 'body'),
  knowledgeSourceWriteLimiter,
  createKnowledgeSite
);

router.get(
  '/stats',
  validateSchema(workspaceParamsSchema, 'params'),
  getKnowledgeSourceStats
);

// The `/knowledge` tree. Declared before `/:sourceId` so "tree" is not
// read as a source id.
router.get(
  '/tree',
  validateSchema(workspaceParamsSchema, 'params'),
  getKnowledgeTree
);

router.get(
  '/:sourceId',
  validateSchema(sourceIdParamsSchema, 'params'),
  getKnowledgeSource
);

router.patch(
  '/:sourceId',
  validateSchema(sourceIdParamsSchema, 'params'),
  validateSchema(updateKnowledgeSourceSchema, 'body'),
  updateKnowledgeSource
);

router.delete(
  '/:sourceId',
  validateSchema(sourceIdParamsSchema, 'params'),
  archiveKnowledgeSource
);

// Re-extraction re-runs the billed LLM path, so it carries the write limiter
// even though it creates no new source.
router.post(
  '/:sourceId/extract',
  validateSchema(sourceIdParamsSchema, 'params'),
  knowledgeSourceWriteLimiter,
  extractKnowledgeSource
);

export default router;
