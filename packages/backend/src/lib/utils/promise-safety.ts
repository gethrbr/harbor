import logger from './logger';
import { isExpectedRefusal } from '../../middleware/error-handler';

// Statistics tracking for health checks
let totalCaughtErrors = 0;
let lastErrorTimestamp: Date | null = null;

/**
 * Get promise safety statistics for health checks.
 */
export const getPromiseSafetyStats = () => ({
  totalCaughtErrors,
  lastErrorTimestamp: lastErrorTimestamp?.toISOString() || null,
  hasPendingIssues:
    lastErrorTimestamp !== null &&
    Date.now() - lastErrorTimestamp.getTime() < 60000,
});

/**
 * Safely logs any type of error or rejection reason
 */
export const logError = (error: unknown, context?: string): void => {
  const prefix = context ? `[${context}] ` : '';

  // An expected refusal is the product working, not a caught error: one info
  // line, no stack, and neither the error level nor the counters `/health`
  // reports.
  if (isExpectedRefusal(error)) {
    logger.info(`${prefix}Refused: ${error.message}`);
    return;
  }

  totalCaughtErrors++;
  lastErrorTimestamp = new Date();

  if (error instanceof Error) {
    logger.error(`${prefix}Error: ${error.message || 'No error message'}`);
    logger.error(`${prefix}Stack: ${error.stack || 'No stack trace'}`);
  } else if (typeof error === 'string') {
    logger.error(`${prefix}String error:`, error);
  } else if (error === null) {
    logger.error(`${prefix}Null error`);
  } else if (error === undefined) {
    logger.error(`${prefix}Undefined error`);
  } else if (typeof error === 'object') {
    try {
      logger.error(`${prefix}Object error:`, JSON.stringify(error, null, 2));
    } catch {
      logger.error(
        `${prefix}Complex object error (cannot stringify):`,
        String(error)
      );
    }
  } else {
    logger.error(
      `${prefix}Unknown error type (${typeof error}):`,
      String(error)
    );
  }
};

/**
 * Global promise rejection handler setup.
 */
export const setupGlobalPromiseHandlers = (): void => {
  // Note: Unhandled rejection tracking is handled by the main handler in
  // server.ts to avoid duplicate logging.

  // Additional debugging for promise rejections
  process.on('rejectionHandled', (promise) => {
    logger.info(
      'Promise rejection was handled after initial rejection:',
      promise
    );
  });

  process.on('warning', (warning) => {
    logger.warn('Process warning:', {
      name: warning.name,
      message: warning.message,
      stack: warning.stack,
    });
  });
};
