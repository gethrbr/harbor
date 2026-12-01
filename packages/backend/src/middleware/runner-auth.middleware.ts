import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { isRunnerTokenRevoked } from '@/routes/runner-token.routes';

interface RunnerTokenPayload {
  sub: string; // userId
  email: string;
  type: 'runner';
  jti: string;
  iat?: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express's Request type is widened through its global namespace
  namespace Express {
    interface Request {
      runnerUserId?: string;
      runnerJti?: string;
    }
  }
}

/**
 * Middleware that authenticates requests using the runner JWT (7-day token).
 * Attaches `runnerUserId` to the request object.
 */
export async function runnerAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Bearer token required' });
    return;
  }

  const token = authHeader.slice(7);
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    logger.error('[RunnerAuth] JWT_SECRET not configured');
    res.status(500).json({ error: 'Server configuration error' });
    return;
  }

  let decoded: RunnerTokenPayload;
  try {
    decoded = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
    }) as RunnerTokenPayload;
  } catch {
    res.status(401).json({ error: 'Invalid or expired runner token' });
    return;
  }

  if (decoded.type !== 'runner' || !decoded.sub) {
    res.status(401).json({ error: 'Invalid runner token' });
    return;
  }

  if (decoded.jti && (await isRunnerTokenRevoked(decoded.jti))) {
    res.status(401).json({ error: 'Runner token revoked' });
    return;
  }

  // Account-deletion gate. We don't track JTIs at runner-token mint
  // time, so we can't enumerate-and-blacklist on user delete. Instead we
  // verify the subject user still exists and isn't blocked. Account deletion
  // (`userService.deleteUser`) keeps the row as a blocked tombstone, so
  // the token stops working on the next call - no schema migration needed.
  //
  // Cost: one indexed PK lookup per runner request. Acceptable alongside
  // the JTI blacklist lookup we already do. Cache later if hot.
  const subject = await prisma.user.findUnique({
    where: { id: decoded.sub },
    select: { isBlocked: true },
  });
  if (!subject || subject.isBlocked) {
    res.status(401).json({ error: 'Runner token revoked' });
    return;
  }

  req.runnerUserId = decoded.sub;
  req.runnerJti = decoded.jti;
  next();
}
