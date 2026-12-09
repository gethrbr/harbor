import { randomUUID } from 'node:crypto';

import compression from 'compression';
import cors from 'cors';
import { Express, NextFunction, Request, Response } from 'express';
import express from 'express';
import rateLimit from 'express-rate-limit';
import hpp from 'hpp';
import jwt from 'jsonwebtoken';

import {
  entryLimitApplies,
  isBodyTooLargeError,
  isJsonLimitError,
  jsonLimitsFor,
  refuseJsonOver,
  tooBigMessage,
} from './json-entry-limit';
import logger from './logger';
import { generalLimiterKey } from './rate-limit-key';
import { requestContextMiddleware } from './request-context';
import { securityConfig } from '../../config/security.config';
import { AppError } from '../../middleware/error-handler';
import { localEditionGate } from '../../middleware/local-edition-gate';
import { createLocalMcpPipe } from '../../middleware/local-mcp-pipe';
import {
  createLocalWebApp,
  localWebAppDir,
} from '../../middleware/local-web-app';
import {
  corsConfig,
  helmetConfig,
  isCsrfExemptPath,
  setupSecurity,
} from '../../middleware/security';

/**
 * True when the request carries a valid HS256 runner JWT Bearer. Mirrors the
 * CSRF Bearer-skip in middleware/security.ts - runner-token requests are
 * cookie-free and origin-independent, so they're exempt from the prod
 * no-Origin mutation guard. Verification (revocation, isBlocked, DPoP) still
 * happens downstream in apiAuthMiddleware/runnerAuthMiddleware; here we only
 * need to know the request is a runner Bearer, not authorize it.
 */
const hasRunnerBearer = (req: Request): boolean => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return false;
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) return false;
  try {
    const decoded = jwt.verify(authHeader.slice(7), jwtSecret, {
      algorithms: ['HS256'],
    }) as { type?: string };
    return decoded.type === 'runner';
  } catch {
    return false;
  }
};

/** True when Express resolved the caller to this machine's loopback address. */
export const isLoopbackCaller = (ip: string | undefined): boolean =>
  ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

/**
 * Sets up all security-related middleware
 */
export const setupSecurityMiddleware = (app: Express): void => {
  // Secure HTTP headers. `helmetConfig` (middleware/security.ts) is the only
  // policy. It is applied first so that early-exit 403s and 429s (the no-Origin
  // mutation guard, CORS, the rate limiters, hpp) go out under it too.
  app.use(helmetConfig);

  // The local edition's front door: loopback Host, its own web Origin, and a
  // credential before any router. See `middleware/local-edition-gate.ts`.
  mountLocalFrontDoor(app);

  // CORS configuration - skip for health checks, which send no Origin header
  app.use((req: Request, res: Response, next: NextFunction): void => {
    if (req.path.startsWith('/health') || req.path.startsWith('/v1/health')) {
      next();
      return;
    }
    // In production, require an Origin header for mutation requests, unless
    // the request authenticates with a runner JWT (a Node HTTP client sends no
    // Origin) or the path is already CSRF-exempt. Verified runner Bearers are
    // CSRF-exempt and origin-independent by design (see middleware/security.ts).
    //
    // The CSRF-exempt check defers to `isCsrfExemptPath` so there is one list
    // of cookie-free routes, not two that can drift. It matches on a
    // path-segment boundary, so `/v1/contextfoo` cannot inherit the exemption
    // of `/v1/context`.
    if (
      !req.headers.origin &&
      process.env.NODE_ENV === 'production' &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      !hasRunnerBearer(req) &&
      !isCsrfExemptPath(req.path)
    ) {
      res
        .status(403)
        .json({ status: 'error', message: 'Origin header required' });
      return;
    }
    cors(corsConfig)(req, res, next);
  });

  // General rate limiting on every API route, for callers that are not this
  // Mac. A loopback caller is skipped in every mode: the local edition (the
  // only edition, `config/env.ts`) answers loopback alone, and there every
  // caller is the person's own app, agent hooks and MCP server sharing
  // 127.0.0.1. One shared bucket of 1000 per 15 minutes ran out in normal use
  // and the app showed "Request failed with status code 429" (2026-12-07).
  const generalLimiter = rateLimit({
    ...securityConfig.rateLimiter.general,
    // Per MCP token on `/v1/mcp-proxy/*`, per IP everywhere else.
    keyGenerator: generalLimiterKey,
    skip: (req: Request): boolean => isLoopbackCaller(req.ip),
  });
  app.use('/v1', generalLimiter);

  // Prevent parameter pollution
  app.use(hpp());

  // Setup additional security middleware (includes CSRF)
  setupSecurity(app);
};

/**
 * The local edition's front door, mounted first after the headers.
 */
function mountLocalFrontDoor(app: Express): void {
  // The web app's own pages, before the gate: a signed-out page must load to
  // say "run `harbor open`". It checks the Host itself and never takes /v1
  // or /mcp (`middleware/local-web-app.ts`).
  const webAppDir = localWebAppDir();
  if (webAppDir) app.use(createLocalWebApp(webAppDir));
  app.use(localEditionGate);
  // `/mcp` goes to the local MCP server, before CORS and body parsing can
  // touch the stream (`middleware/local-mcp-pipe.ts`).
  app.use(createLocalMcpPipe());
}

/**
 * Sets up body parsing middleware
 */
export const setupBodyParsing = (app: Express): void => {
  // JSON body parsing, skipped for multipart/form-data requests.
  //
  // `refuseOversizedJson` counts the body's entries on the raw bytes before the
  // parse (see `json-entry-limit.ts` for why, and for the one exempt route).
  app.use((req: Request, res: Response, next: NextFunction) => {
    const contentType = req.get('Content-Type');
    if (contentType && contentType.includes('multipart/form-data')) {
      // Skip body parsing for multipart requests, let multer handle it
      return next();
    }
    // One route takes a bigger body (`ROUTE_JSON_LIMITS`), still counted.
    const limits = jsonLimitsFor(req.method, req.path);
    const verify = entryLimitApplies(req.method, req.path)
      ? refuseJsonOver(limits.entries)
      : undefined;
    // Parse JSON for all other requests (including those with undefined content-type)
    express.json({ limit: limits.bytes, verify })(req, res, (err?: unknown) => {
      // As an AppError, so the error handler answers 413 / 415 in the usual
      // shape and does not report a client's oversized body as a 500.
      if (isJsonLimitError(err)) {
        return next(new AppError(err.message, err.status));
      }
      if (isBodyTooLargeError(err)) {
        return next(
          new AppError(tooBigMessage(req.method, req.path, err.length), 413)
        );
      }
      next(err);
    });
  });

  // No URL-encoded parser: a form body is what a cross-site HTML form sends,
  // and the local edition takes JSON only. Its gate already refuses one.
};

/**
 * Sets up utility middleware (compression, logging, request ID)
 */
export const setupUtilityMiddleware = (app: Express): void => {
  // Request ID middleware - attach unique ID for tracing
  // Uses incoming x-request-id header if present (from load balancer), otherwise generates one
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = (req.headers['x-request-id'] as string) || randomUUID();
    req.headers['x-request-id'] = requestId;
    res.setHeader('x-request-id', requestId);
    next();
  });

  // Open the async-local request scope so every log line emitted downstream
  // carries `ip` and `requestId` automatically (see lib/utils/logger.ts).
  // Mounted directly after the request-id middleware because it reads the
  // header that one guarantees.
  app.use(requestContextMiddleware);

  app.use(compression());

  // Memory delta logging middleware - logs requests that use significant memory
  // Enable by setting MEMORY_DEBUG=true in environment
  if (process.env.MEMORY_DEBUG === 'true') {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const beforeMemory = process.memoryUsage().heapUsed;

      res.on('finish', () => {
        const afterMemory = process.memoryUsage().heapUsed;
        const deltaBytes = afterMemory - beforeMemory;
        const deltaMB = deltaBytes / 1024 / 1024;

        // Only log if memory delta > 1MB (significant change)
        if (deltaMB > 1) {
          logger.warn(
            `[MemoryDelta] +${deltaMB.toFixed(2)}MB for ${req.method} ${req.originalUrl}`
          );
        }
        // Also log negative deltas (GC happened during request)
        if (deltaMB < -5) {
          logger.info(
            `[MemoryDelta] ${deltaMB.toFixed(2)}MB (GC) for ${req.method} ${req.originalUrl}`
          );
        }
      });

      next();
    });
    logger.info('[MemoryDebug] Memory delta logging enabled');
  }

  // Request logging middleware - logs on response finish
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startTime = Date.now();
    const requestId = req.headers['x-request-id'] as string;

    // Log when response finishes (more reliable than overriding res.end)
    res.on('finish', () => {
      const duration = Date.now() - startTime;
      logger.info(
        `[${requestId}] ${req.method} ${req.originalUrl} - ${req.ip} - ${res.statusCode} (${duration}ms)`
      );
    });

    next();
  });
};
