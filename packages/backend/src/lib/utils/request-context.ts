import { AsyncLocalStorage } from 'node:async_hooks';

import type { NextFunction, Request, Response } from 'express';

/**
 * Per-request fields that every log line emitted during the request should
 * carry, without each call site having to thread them through.
 */
interface RequestContext {
  /**
   * Client IP. Resolves to the real end-user address because `app.ts` sets
   * `trust proxy` to 1 - Express then reads the last `X-Forwarded-For` hop
   * appended by the proxy in front rather than the proxy's own address.
   */
  ip?: string;
  /** Correlation id, shared with the `x-request-id` response header. */
  requestId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * The context for the in-flight request, or undefined outside a request
 * (startup, cron jobs, workers, tests).
 */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/**
 * Opens an async-local scope for the request so anything awaited downstream -
 * including the logger format in `logger.ts` - can read `ip`/`requestId`
 * without an explicit parameter.
 *
 * Must run before any middleware whose logs should carry these fields;
 * `setupUtilityMiddleware` mounts it first, immediately after the request-id
 * assignment it depends on.
 */
function runWithRequestContext(
  context: RequestContext,
  next: () => void
): void {
  storage.run(context, next);
}

/**
 * Express middleware form. `next()` is invoked inside the storage scope, so
 * the whole downstream chain inherits the context.
 */
export function requestContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  runWithRequestContext(
    {
      ip: req.ip,
      requestId: req.headers['x-request-id'] as string | undefined,
    },
    next
  );
}
