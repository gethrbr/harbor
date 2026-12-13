import { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { postRecallPreview } from '@/controllers/recall-preview.controller';
import {
  recallPreviewBodySchema,
  recallPreviewParamsSchema,
} from '@/lib/validations/recall-preview.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

/**
 * The app asks once a pause in typing (400 ms, one request at a time), so a
 * person typing steadily makes well under one a second. Each runs a ranking, so
 * it is bounded per person beside the general limiter, which skips the local
 * app's loopback calls. A refusal records nothing: the preview writes nothing.
 */
const recallPreviewLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req: Request): string => {
    const authReq = req as Request & { user?: { id?: string } };
    if (authReq.user?.id) return authReq.user.id;
    return req.ip ? ipKeyGenerator(req.ip) : 'anonymous';
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many previews. The next pause in typing asks again.',
  },
});

const router = Router({ mergeParams: true });

// A POST for the words' sake (they stay out of URLs and access logs); it reads
// and records nothing. Readable by anyone in the workspace, for themselves.
router.post(
  '/',
  recallPreviewLimiter,
  validateSchema(recallPreviewParamsSchema, 'params'),
  validateSchema(recallPreviewBodySchema, 'body'),
  postRecallPreview
);

export default router;
