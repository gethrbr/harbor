import type { Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { prisma } from '@/lib/utils/db';
import { logSecurityEvent } from '@/services/security-logger.service';

/**
 * The caller's address as a limiter key. An IPv6 address counts by its /56
 * network, since one IPv6 caller holds a whole block and would otherwise get
 * a fresh limit per address.
 */
function ipKey(req: Request): string {
  return req.ip ? ipKeyGenerator(req.ip) : 'anonymous';
}

/**
 * Rate limiter for AI agent message endpoints.
 * Limits messages to prevent token abuse and DoS attacks.
 */
export const aiMessageRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute window
  max: 30, // 30 messages per minute per user
  keyGenerator: (req: Request) => {
    // Use authenticated user ID, falling back to IP
    const authReq = req as Request & { auth?: { userId?: string } };
    return authReq.auth?.userId || ipKey(req);
  },
  message: {
    status: 'error',
    message: 'Too many AI requests. Please wait a moment before trying again.',
    retryAfter: 60,
  },
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req: Request, res: Response) => {
    const authReq = req as Request & { auth?: { userId?: string } };
    const userId = authReq.auth?.userId || 'anonymous';

    // Log security event
    await logSecurityEvent(prisma, {
      type: 'RATE_LIMIT_EXCEEDED',
      userId,
      details: {
        endpoint: 'ai_message',
        ip: req.ip,
        path: req.path,
      },
      severity: 'MEDIUM',
    });

    res.status(429).json({
      status: 'error',
      message:
        'Too many AI requests. Please wait a moment before trying again.',
      retryAfter: 60,
    });
  },
});

/**
 * Rate limiter for approval operations.
 */
export const approvalRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute window
  max: 60, // 60 approvals per minute (bulk operations)
  keyGenerator: (req: Request) => {
    const authReq = req as Request & { auth?: { userId?: string } };
    return authReq.auth?.userId || ipKey(req);
  },
  message: {
    status: 'error',
    message: 'Too many approval requests. Please wait a moment.',
    retryAfter: 60,
  },
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req: Request, res: Response) => {
    const authReq = req as Request & { auth?: { userId?: string } };
    const userId = authReq.auth?.userId || 'anonymous';

    await logSecurityEvent(prisma, {
      type: 'RATE_LIMIT_EXCEEDED',
      userId,
      details: {
        endpoint: 'approval',
        ip: req.ip,
        path: req.path,
      },
      severity: 'LOW',
    });

    res.status(429).json({
      status: 'error',
      message: 'Too many approval requests. Please wait a moment.',
      retryAfter: 60,
    });
  },
});

/**
 * `harbor init`'s one-time import of a repo's agent-rules files
 * (`services/repo-rules-import.service.ts`). One request can distill up to ten
 * files, two model calls a section, so it is bounded per person by the hour.
 * The import itself runs once per repo and path; this stops a loop, not a
 * person. Keyed by user as `knowledge-source-rate-limit.ts` is, for its reason:
 * an office behind one NAT is not one person.
 */
const keyByUser = (req: Request): string => {
  const authReq = req as Request & { user?: { id?: string } };
  return authReq.user?.id || ipKey(req);
};

export const rulesImportRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: keyByUser,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req: Request, res: Response) => {
    await logSecurityEvent(prisma, {
      type: 'RATE_LIMIT_EXCEEDED',
      userId: keyByUser(req),
      details: {
        endpoint: 'rules_import',
        ip: req.ip,
        path: req.path,
      },
      severity: 'LOW',
    });

    res.status(429).json({
      status: 'error',
      message:
        'Too many rules imports in the last hour. Try again later; nothing was lost.',
      retryAfter: 3600,
    });
  },
});
