import type { Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { prisma } from '@/lib/utils/db';
import { logSecurityEvent } from '@/services/security-logger.service';

/**
 * The mitigation that had to ship in the same change
 * as the permission opening, not after it.
 *
 * Adding a knowledge source fires a fire-and-forget LLM extraction billed to
 * the workspace owner (`KnowledgeSourceService.triggerExtraction`), and
 * everyone in the workspace can add one, so the cost surface is everyone with
 * a login.
 *
 * Keyed by authenticated user, not by IP: the thing being bounded is per-person
 * spend, and a whole office behind one NAT is not one person.
 */
const WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_WRITES_PER_WINDOW = 20;

const keyByUser = (req: Request): string => {
  const authReq = req as Request & { user?: { id?: string } };
  return authReq.user?.id || (req.ip ? ipKeyGenerator(req.ip) : 'anonymous');
};

export const knowledgeSourceWriteLimiter = rateLimit({
  windowMs: WINDOW_MS,
  max: MAX_WRITES_PER_WINDOW,
  keyGenerator: keyByUser,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req: Request, res: Response) => {
    await logSecurityEvent(prisma, {
      type: 'RATE_LIMIT_EXCEEDED',
      userId: keyByUser(req),
      details: {
        endpoint: 'knowledge_source_write',
        ip: req.ip,
        path: req.path,
      },
      severity: 'MEDIUM',
    });

    res.status(429).json({
      status: 'error',
      message:
        "You've added a lot of knowledge in the last hour. Give the extractor a moment to catch up and try again shortly.",
      retryAfter: WINDOW_MS / 1000,
    });
  },
});
