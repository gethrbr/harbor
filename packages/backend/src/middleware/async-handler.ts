import { Request, Response, NextFunction } from 'express';

import { AuthRequest } from '@/lib/types/auth';

type AsyncHandler = (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => Promise<unknown>;

export const asyncHandler =
  (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req as AuthRequest, res, next)).catch(next);
  };
