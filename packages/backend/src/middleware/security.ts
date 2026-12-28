/**
 * Security Middleware Configuration
 *
 * Consolidated security settings for rate limiting, CORS, and HTTP headers.
 * This is the single source of truth for security configurations.
 */

import { randomBytes } from 'node:crypto';

import cookieParser from 'cookie-parser';
import { doubleCsrf } from 'csrf-csrf';
import { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';

import { localWebOrigins } from '@/config/local-web-origin';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

/**
 * Check if we're in production mode
 */
const isProduction = (): boolean => process.env.NODE_ENV === 'production';

// ============ Rate Limiting Configuration ============

// The general limiter is declared inline in `lib/utils/middleware.ts` and
// mounted on `/v1`. Credential paths are covered by `loginLimiter` below
// (5 per 15 minutes). The sign-in steps have their own limiters
// (`signInStepLimiter`).

/**
 * Login specific limiter (more strict to prevent brute force)
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // limit each IP to 5 login attempts per windowMs
  message: {
    status: 'error',
    message: 'Too many login attempts, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
  // No custom keyGenerator. express-rate-limit's default keys on `req.ip`,
  // which, with `app.set('trust proxy', 1)` (app.ts), resolves to the last
  // X-Forwarded-For hop, the one the trusted proxy appended. A custom
  // `x-forwarded-for[0]` key is attacker-spoofable (fresh header, fresh
  // bucket, limit never trips).
});

/**
 * A limiter with its own counter, for one step of signing in.
 *
 * The install-secret mint and the runner-token refresh each count on their
 * own, so no step can use up another's budget. A shared bucket of 5 per 15
 * minutes would lock the CLI out after a few sign-ins, and a machine holding a
 * revoked runner token would spend one on every hook call.
 *
 * None of these routes takes a guessable secret (the install secret, a signed
 * runner JWT), so
 * the strict brute-force ceiling of `loginLimiter` protects nothing on them.
 * Keyed on `req.ip`, for the reason given on `loginLimiter`.
 */
export function signInStepLimiter(max: number): ReturnType<typeof rateLimit> {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    message: {
      status: 'error',
      message:
        'Too many sign-in attempts from this network, please try again later',
    },
    standardHeaders: true,
    legacyHeaders: false,
  });
}

/**
 * `POST /auth/local-token`: the CLI's install-secret mint.
 */
export const tokenExchangeLimiter = signInStepLimiter(30);
/**
 * `POST /auth/runner-token/refresh`. Higher, because every hook process on every
 * machine behind the IP may call it, and a revoked token calls it once per hook.
 */
export const runnerTokenRefreshLimiter = signInStepLimiter(120);

// ============ CORS Configuration ============

/**
 * CORS origin validator function
 * In production, blocks requests with no origin header (non-browser requests)
 */
type CorsOriginCallback = (
  err: Error | null,
  origin?: boolean | string
) => void;

const corsOriginValidator = (
  origin: string | undefined,
  callback: CorsOriginCallback
): void => {
  // Allow requests with no origin header: same-origin requests, proxies that
  // strip Origin, server-to-server calls and mobile apps. Security is still
  // enforced by the authentication middleware.
  if (!origin) {
    callback(null, true);
    return;
  }

  // The local edition allows its own web app and nothing else, whatever
  // NODE_ENV says: no ALLOWED_ORIGINS and no "any localhost" rule.
  // `localEditionGate` refused every other Origin before this ran; this keeps
  // CORS saying the same.
  if (localWebOrigins().includes(origin)) {
    callback(null, origin);
    return;
  }
  callback(new AppError('CORS: Origin not allowed', 403));
};

// CSRF Protection configuration using csrf-csrf (modern, maintained package)
// CRITICAL: __Host- prefix requires secure: true (HTTPS only)
// In development (HTTP), we use a regular cookie name without __Host-
const isProd = isProduction();
// Local is the default edition whenever HARBOR_EDITION is unset or 'local'.
const isLocal =
  !process.env.HARBOR_EDITION || process.env.HARBOR_EDITION === 'local';
// Plain HTTP on loopback in the local edition: `__Host-` and `secure: true` make
// Safari/WebKit drop the CSRF cookie on http://localhost / http://127.0.0.1.
const useSecureCsrfCookie = isProd && !isLocal;

const isLoopbackIp = (ip: string | undefined): boolean =>
  ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

/**
 * The CSRF signing secret. Production refuses to start without `CSRF_SECRET`.
 * Anywhere else an unset one becomes 32 random bytes made once per process:
 * there is no fixed fallback anyone could read in this repository and use to
 * sign a token. The cost is that a token issued before a restart stops
 * working, and the web app asks for a new one.
 */
function resolveCsrfSecret(): string {
  const configured = process.env.CSRF_SECRET;
  if (configured) return configured;
  if (isProd) throw new Error('CSRF_SECRET must be set in production');
  return randomBytes(32).toString('hex');
}

const csrfSecret = resolveCsrfSecret();

// Validate secret length (must be at least 32 characters for security)
if (csrfSecret.length < 32) {
  throw new Error('CSRF_SECRET must be at least 32 characters long');
}

const {
  generateCsrfToken, // Generates CSRF tokens
  doubleCsrfProtection, // The middleware to protect routes
} = doubleCsrf({
  getSecret: () => csrfSecret,
  // __Host- prefix only in production over HTTPS (requires secure=true)
  cookieName: useSecureCsrfCookie ? '__Host-psifi-csrf' : 'psifi-csrf',
  cookieOptions: {
    sameSite: 'lax', // 'lax' is more compatible than 'strict'
    path: '/',
    secure: useSecureCsrfCookie,
    httpOnly: true,
  },
  size: 64, // Token size
  ignoredMethods: ['GET', 'HEAD', 'OPTIONS'], // Methods that don't need CSRF protection
  getSessionIdentifier: (req) => {
    // Key on `req.ip` only, for the reason given on `loginLimiter`. Reading
    // `x-forwarded-for[0]` instead would take the first, client-supplied
    // entry: spoofable, so an attacker could pick their own CSRF session
    // identifier per request. In the local edition, normalize IPv4/IPv6
    // loopback so `::1` and `127.0.0.1` share one session identifier.
    if (isLocal && isLoopbackIp(req.ip)) return 'loopback';
    return req.ip || '127.0.0.1';
  },
});

// Export the protection middleware
export const csrfProtection = doubleCsrfProtection;

/**
 * Route subtrees exempt from CSRF. Every entry is a genuinely cookie-free auth
 * path - a signature-verified webhook, or a Bearer/secret-authenticated
 * machine endpoint - so there is no cookie for an attacker to ride.
 */
const CSRF_EXEMPT_PREFIXES: readonly string[] = [
  '/v1/csrf-token', // the token endpoint itself
  // The two runner-token routes, both authenticated by the runner Bearer
  // itself. The rest of the `/v1/auth/runner-token` subtree is not exempt.
  '/v1/auth/runner-token/refresh',
  '/v1/auth/runner-token/revoke',
  '/v1/mcp-proxy', // MCP server internal calls (x-mcp-secret, not cookies)
  '/v1/context', // CLI/IDE KG-parity loop - forwarded MCP Bearer, no cookies
];

/**
 * The local edition's mint (`routes/local-auth.routes.ts`): the install secret
 * in the body IS the credential, and the CLI sends no cookie.
 */
const LOCAL_CSRF_EXEMPT_PATHS: readonly string[] = ['/v1/auth/local-token'];

/**
 * True when `path` is inside one of the exempt subtrees.
 *
 * Matched on a path-segment boundary, not with a bare `startsWith`: a bare
 * prefix test would make `/v1/context` also match `/v1/contextfoo`, so a route
 * whose name merely begins with an exempt one would lose CSRF protection.
 */
export function isCsrfExemptPath(path: string): boolean {
  const prefixes = [...CSRF_EXEMPT_PREFIXES, ...LOCAL_CSRF_EXEMPT_PATHS];
  return prefixes.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );
}

/**
 * Did a Bearer that failed `jwt.verify` fail *because a runner token ran out*?
 *
 * Authorises nothing. It runs only inside the `catch` of a verification that
 * already failed, and its single caller uses the answer to pick between two
 * rejections: an honest 401 or the misleading 403 the CSRF gate would emit.
 * `jwt.decode` is unverified, so the `type` claim here is a self-declared
 * label; that is safe because no branch downstream of it calls `next()`.
 *
 * Both conditions are required. `TokenExpiredError` alone would also catch an
 * expired *session* token, whose owner should keep getting the CSRF answer;
 * `type === 'runner'` alone would let a forged or tampered token pick its own
 * error message. Together they describe exactly one thing: a credential we
 * really did issue, which really has lapsed.
 */
function isExpiredRunnerToken(raw: string, err: unknown): boolean {
  if (!(err instanceof jwt.TokenExpiredError)) return false;
  const decoded = jwt.decode(raw);
  return (
    decoded !== null &&
    typeof decoded === 'object' &&
    (decoded as { type?: unknown }).type === 'runner'
  );
}

/**
 * CORS configuration with enhanced security
 */
export const corsConfig = {
  origin: corsOriginValidator,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-CSRF-Token',
    'X-Requested-With',
    // The local edition's web app sends it beside its session cookie
    // (`lib/auth/local-session.ts`). Being non-simple is the point: another
    // origin cannot send it without a preflight, which the gate refuses.
    'X-Harbor-Client',
    // The key the local session cookie is bound to (same file).
    'X-Harbor-Session-Key',
  ],
  exposedHeaders: ['Set-Cookie', 'X-RateLimit-Limit', 'X-RateLimit-Remaining'],
  maxAge: 86400, // 24 hours
  preflightContinue: false,
  optionsSuccessStatus: 204,
};

// ============ Helmet Security Headers Configuration ============

/**
 * Enhanced Helmet security headers
 */
export const helmetConfig = helmet({
  // Content Security Policy - restrict resource loading
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"], // Needed for inline styles
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
      connectSrc: ["'self'"].filter(Boolean),
      fontSrc: ["'self'", 'https:', 'data:'],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: isProduction() ? [] : null,
    },
  },
  // HTTP Strict Transport Security
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true,
  },
  // Prevent clickjacking
  frameguard: {
    action: 'deny',
  },
  // Prevent MIME type sniffing
  noSniff: true,
  // XSS Protection (legacy but still useful for older browsers)
  xssFilter: true,
  // Referrer Policy - don't leak referrer info
  referrerPolicy: {
    policy: 'strict-origin-when-cross-origin',
  },
  // DNS Prefetch Control
  dnsPrefetchControl: {
    allow: false,
  },
  // IE No Open - prevent IE from executing downloads
  ieNoOpen: true,
  // Permitted Cross-Domain Policies
  permittedCrossDomainPolicies: {
    permittedPolicies: 'none',
  },
  // Cross-Origin configurations
  crossOriginEmbedderPolicy: false, // Disable for compatibility with external resources
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  crossOriginResourcePolicy: { policy: 'same-site' },
  // Hide X-Powered-By header
  hidePoweredBy: true,
});

// Function to setup all security middleware
export const setupSecurity = (app: Express) => {
  // CRITICAL: Cookie parser must be initialized before CSRF protection
  app.use(cookieParser());

  // Helmet is not applied here. `setupSecurityMiddleware` (lib/utils/middleware.ts)
  // installs `helmetConfig` as its first middleware, ahead of the guards that can
  // end a request early, and calls this function at its end. A second `app.use`
  // here would just re-set the same headers further down the chain.

  // Add a route to get CSRF token for frontend (before CSRF middleware)
  app.get('/v1/csrf-token', (req: Request, res: Response) => {
    try {
      // Generate a new CSRF token
      const csrfToken = generateCsrfToken(req, res);

      logger.info('CSRF token generated successfully', {
        ip: req.ip,
        forwarded: req.headers['x-forwarded-for'],
        cookieName: useSecureCsrfCookie ? '__Host-psifi-csrf' : 'psifi-csrf',
      });

      res.json({ csrfToken });
    } catch (err) {
      logger.error('Error generating CSRF token:', {
        error: err instanceof Error ? err.message : String(err),
        ip: req.ip,
      });
      res.status(500).json({ error: 'Failed to generate CSRF token' });
    }
  });

  // Apply CSRF protection to every route but the cookie-free ones
  app.use((req, res, next) => {
    // Skip CSRF protection for the cookie-free routes (`CSRF_EXEMPT_PREFIXES`)
    if (isCsrfExemptPath(req.path)) {
      return next();
    }

    // Skip CSRF for requests authenticated with a runner token (Bearer auth,
    // not cookies, so there is no cookie for an attacker to ride)
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const jwtSecret = process.env.JWT_SECRET;
      if (jwtSecret) {
        const raw = authHeader.slice(7);
        try {
          // Pin the algorithm, as at every other verify site.
          const decoded = jwt.verify(raw, jwtSecret, {
            algorithms: ['HS256'],
          }) as { type?: string };
          if (decoded.type === 'runner') {
            return next();
          }
        } catch (err) {
          // The bypass above needs `verify` to succeed, and an expired token
          // fails it, so without this branch an expired runner token would fall
          // into the browser's CSRF gate and get a confusing 403
          // `EBADCSRFTOKEN`.
          //
          // Answer 401 for a token that claims to be a runner token and failed
          // verification. Nothing is granted, since the request is rejected
          // either way, and the client learns the real reason. Every CLI and
          // hook recovery path branches on 401 (`api.ts`'s `unauthorized`,
          // `_shared.mjs`'s heal), and a 403 about browsers is a rejection none
          // of them can act on.
          //
          // The bypass itself is not widened. `decodeUnverified` is used only to
          // pick the error, never to authorise: an unverified `type: 'runner'`
          // claim reaches `next()` nowhere in this branch.
          if (isExpiredRunnerToken(raw, err)) {
            return res.status(401).json({
              status: 'error',
              code: 'RUNNER_TOKEN_EXPIRED',
              message:
                'Runner token expired or invalid. Sign in again (`harbor login`).',
            });
          }
          // Not a runner token - continue to CSRF check
        }
      }
    }

    // Apply CSRF protection to all other routes (GET/HEAD/OPTIONS already ignored in config)
    csrfProtection(req, res, (err) => {
      if (err) {
        logger.error('CSRF validation failed:', {
          path: req.path,
          method: req.method,
          error: err.message,
          hasToken: !!req.headers['x-csrf-token'],
          token: req.headers['x-csrf-token'] ? 'present' : 'missing',
          cookies: Object.keys(req.cookies || {}),
          ip: req.ip,
        });

        // Return a proper 403 response with recognizable error format
        // This allows the frontend to detect CSRF errors and retry with a fresh token
        return res.status(403).json({
          status: 'error',
          code: 'EBADCSRFTOKEN',
          message:
            'Invalid or expired CSRF token. Please refresh and try again.',
        });
      }
      next();
    });
  });
};
