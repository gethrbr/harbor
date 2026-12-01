import { NextFunction, Request, Response } from 'express';
import { ZodSchema } from 'zod';

import { AppError } from '@/middleware/error-handler';

export type Resource = 'params' | 'query' | 'body';

export const validateSchema =
  <T extends ZodSchema>(schema: T, type: Resource) =>
  (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req[type]);

    if (!result.success) {
      const error = new AppError('Validation failed', 400);
      error.details = {
        status: 'error',
        type: `Invalid ${type}`,
        errors: result.error.issues.map((err) => ({
          field: err.path.join('.'),
          message: err.message,
          code: err.code,
        })),
      };
      return next(error);
    }

    // Add the validated data to the request
    req[type] = result.data;
    return next();
  };
