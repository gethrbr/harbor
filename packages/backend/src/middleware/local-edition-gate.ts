import { NextFunction, Request, Response } from 'express';

import { localWebOrigins } from '@/config/local-web-origin';

import { authenticateLocalRequest } from './api-auth';

/**
 * The local edition's front door (`HARBOR_EDITION=local`).
 *
 * Harbor's output lands in a coding agent as trusted context, so a web page that
 * could write a rule into the local app could steer an agent that runs commands
 * on the developer's machine. The app is closed to every caller that does not
 * hold a credential from the install, even though there is no login screen.
 *
 * Mounted by `setupSecurityMiddleware` straight after helmet, before CORS, the
 * origin guard, the rate limiters, body parsing and every router. In order:
 * 1. Host must be `localhost`, `127.0.0.1` or `[::1]` (any port). A DNS
 *    rebinding page sends its own domain as the Host, so it stops here.
 * 2. Origin, when the browser sends one, must be the web app's
 *    (`HARBOR_WEB_ORIGIN`). No "any localhost" rule: a dev server on another
 *    port is another origin.
 * 3. Bodies are JSON or multipart. A urlencoded or text/plain body is what
 *    an HTML form sends, and nothing in Harbor takes one.
 * 4. A credential for every path but the public few: a runner token or the
 *    browser session (`authenticateLocalRequest`). Three prefixes check their
 *    own credential on every route and are left to it:
 *    `/v1/runner/*` (`runnerAuthMiddleware`), and `/v1/context/*` and
 *    `/v1/mcp-proxy/*` (the MCP Bearer the CLI hooks and the MCP server send,
 *    minted from a runner token, so it too comes from the install). `/mcp`
 *    is piped to the local MCP server, which checks that same bearer.
 *
 * Do not replace the credential check with a stub that signs every request in as the local
 * user.
 */

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Paths anyone on the machine may call: the probes and the two sign-in doors. */
const isPublic = (req: Request): boolean => {
  const path = req.path;
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    (path === '/v1/health' || path.startsWith('/v1/health/'))
  ) {
    return true;
  }
  if (req.method === 'POST' && path === '/v1/auth/local-token') return true;
  if (req.method === 'GET' && path === '/v1/auth/local-session') return true;
  return false;
};

/** Routers that authenticate every request themselves (see the credential rule above). */
const SELF_AUTHENTICATING_PREFIXES = [
  '/v1/auth/runner-token/refresh',
  '/v1/auth/runner-token/revoke',
  '/v1/context',
  '/v1/mcp-proxy',
  // The local MCP server, behind `local-mcp-pipe.ts`: it verifies every bearer
  // as production does (`mcp-server/src/lib/local-edition.ts`).
  '/mcp',
];

const isSelfAuthenticating = (path: string): boolean =>
  SELF_AUTHENTICATING_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );

/** `Host` without its port, lower-cased; IPv6 keeps its brackets. */
export function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(0, end + 1) : null;
  }
  return value.split(':')[0] || null;
}

export function isAllowedLocalHost(host: string | undefined): boolean {
  const name = hostnameOf(host);
  return name !== null && LOOPBACK_HOSTNAMES.has(name);
}

const FORM_BODY_TYPES = ['application/x-www-form-urlencoded', 'text/plain'];

const isFormBody = (req: Request): boolean => {
  const type = (req.get('content-type') ?? '').toLowerCase();
  return FORM_BODY_TYPES.some((form) => type.startsWith(form));
};

const refuse = (res: Response, status: number, message: string): void => {
  res.status(status).json({ status: 'error', message });
};

export const localEditionGate = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!isAllowedLocalHost(req.headers.host)) {
    refuse(
      res,
      403,
      'This local Harbor answers only on localhost or 127.0.0.1. The request named another host, which is what a DNS rebinding page does.'
    );
    return;
  }

  const origin = req.headers.origin;
  if (origin && !localWebOrigins().includes(origin)) {
    refuse(
      res,
      403,
      `Origin ${origin} may not call this local Harbor. Only the web app (HARBOR_WEB_ORIGIN) may.`
    );
    return;
  }

  // A CORS preflight carries no credential. Its Origin passed above, so let
  // CORS answer it.
  if (req.method === 'OPTIONS') {
    next();
    return;
  }

  if (isFormBody(req)) {
    refuse(
      res,
      415,
      'This local Harbor takes JSON bodies (or multipart uploads), not form or text bodies.'
    );
    return;
  }

  if (isPublic(req) || isSelfAuthenticating(req.path)) {
    next();
    return;
  }

  try {
    const outcome = await authenticateLocalRequest(req);
    if (outcome.kind === 'ok') {
      next();
      return;
    }
    res.status(outcome.status).json(outcome.body);
  } catch (error) {
    next(error);
  }
};
