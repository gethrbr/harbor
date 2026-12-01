import crypto from 'crypto';

import { Request, Response, NextFunction, ErrorRequestHandler } from 'express';

import logger from '../lib/utils/logger';

/**
 * Generate a unique request ID for error tracking
 */
function generateRequestId(): string {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * Check if we're in production mode
 */
function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Sanitize error message for production (hide sensitive details)
 */
function sanitizeErrorMessage(message: string, statusCode: number): string {
  // For 5xx errors in production, return a generic message
  if (isProduction() && statusCode >= 500) {
    return 'An unexpected error occurred. Please try again later.';
  }
  return message;
}

export class AppError extends Error {
  statusCode: number;
  status: string;
  isOperational: boolean;
  details?: unknown;
  originalError?: Error | unknown;
  /**
   * A refusal the product means to make (a usage limit), not a fault: logged
   * at info, and kept off the error level and the error counters, because an
   * alarm that counts error lines would page on routine refusals.
   */
  expected = false;

  constructor(
    message: string,
    statusCode: number,
    originalError?: Error | unknown
  ) {
    super(message);
    this.statusCode = statusCode;
    this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
    this.isOperational = true;
    this.originalError = originalError;

    Error.captureStackTrace(this, this.constructor);
  }
}

/** Whether `error` is a refusal the product means to make (`AppError.expected`). */
export function isExpectedRefusal(error: unknown): error is AppError {
  return error instanceof AppError && error.expected;
}

export const errorHandler: ErrorRequestHandler = (
  err: Error | AppError,
  req: Request,
  res: Response,
  _next: NextFunction
) => {
  // Generate request ID for error tracking
  const requestId = generateRequestId();

  // Set defaults
  let statusCode = 500;
  let message = 'Internal Server Error';
  let details: unknown = undefined;

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    message = err.message;
    details = err.details;

    // Log the AppError with request ID. An expected refusal is the product
    // saying no, so it goes at info (`AppError.expected`).
    logger[isExpectedRefusal(err) ? 'info' : 'error'](
      `${err.status} - ${err.message} - ${req.originalUrl} - ${req.method} - ${req.ip}`,
      { requestId }
    );

    // If there's an original error, log its details for debugging
    if (err.originalError) {
      const originalError = err.originalError as Error & {
        errors?: unknown;
        status?: number;
      };
      const errorDetails: Record<string, unknown> = {
        requestId,
        name: originalError.name,
        message: originalError.message,
        stack: !isProduction() ? originalError.stack : undefined,
      };
      // Include the wrapped error's own details if available
      if (originalError.errors) {
        errorDetails.providerErrors = originalError.errors;
      }
      if (originalError.status) {
        errorDetails.statusCode = originalError.status;
      }
      logger.error('Original error details:', errorDetails);
    }
  } else {
    // Check if a status code was set on the response before the error was thrown
    // This happens when controllers call res.status(xxx) before throwing
    if (res.statusCode && res.statusCode !== 200) {
      statusCode = res.statusCode;
      message = err.message;
    }
    // Handle other types of errors
    else if (err.name === 'ValidationError') {
      statusCode = 400;
      message = err.message;
    } else if (err.name === 'JsonWebTokenError') {
      statusCode = 401;
      message = 'Invalid token. Please log in again.';
    } else if (err.name === 'TokenExpiredError') {
      statusCode = 401;
      message = 'Your token has expired. Please log in again.';
    }

    logger.error(
      `Error ${statusCode} - ${err.name}: ${err.message} - ${req.originalUrl} - ${req.method} - ${req.ip}`,
      { requestId }
    );
    if (!isProduction()) {
      logger.error(err.stack);
    }
  }

  // Sanitize error message for production (hide internal details for 5xx errors)
  const sanitizedMessage = sanitizeErrorMessage(message, statusCode);

  // Build response object
  const responseBody: {
    status: string;
    message: string;
    requestId: string;
    details?: unknown;
    stack?: string;
  } = {
    status: statusCode >= 500 ? 'error' : 'fail',
    message: sanitizedMessage,
    requestId, // Always include requestId for support/debugging
  };

  // Only include details in non-production or for non-5xx errors
  if (details && (!isProduction() || statusCode < 500)) {
    responseBody.details = details;
  }

  // Only include stack trace in development
  if (!isProduction() && err.stack) {
    responseBody.stack = err.stack;
  }

  res.status(statusCode).json(responseBody);
};

export const notFound = (req: Request, res: Response, next: NextFunction) => {
  const error = new AppError(`Not Found - ${req.originalUrl}`, 404);
  next(error);
};
