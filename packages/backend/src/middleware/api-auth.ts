import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import {
  LOCAL_SESSION_COOKIE,
  LOCAL_SESSION_KEY_HEADER,
  LOCAL_WEB_CLIENT_HEADER,
  LOCAL_WEB_CLIENT_VALUE,
  readCookie,
  verifyLocalSession,
} from '@/lib/auth/local-session';
import { prisma } from '@/lib/utils/db';
import { isRunnerTokenRevoked } from '@/routes/runner-token.routes';

import type { SignedInRequest } from './signed-in-request';

/** Outcome of the runner-token attempt. */
type RunnerTokenOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'not-runner' };

/**
 * Verify a long-lived runner token. If valid, sets req.user directly.
 */
export async function tryRunnerToken(
  req: Request
): Promise<RunnerTokenOutcome> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return { kind: 'not-runner' };

  const token = authHeader.slice(7);
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) return { kind: 'not-runner' };

  try {
    const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as {
      sub?: string;
      type?: string;
      jti?: string;
      email?: string;
    };
    if (decoded.sub && decoded.type === 'runner') {
      if (decoded.jti && (await isRunnerTokenRevoked(decoded.jti))) {
        return { kind: 'not-runner' };
      }

      const user = await prisma.user.findUnique({
        where: { id: decoded.sub },
        select: {
          id: true,
          email: true,
          name: true,
          isBlocked: true,
        },
      });
      // Account-deletion / block gate (mirrors runnerAuthMiddleware): a
      // blocked user's 7-day runner JWT must stop working on the main API
      // immediately, not linger until token expiry.
      if (!user || user.isBlocked) return { kind: 'not-runner' };

      // Set req.user directly - this is what controllers actually read.
      const signedInReq = req as SignedInRequest;
      signedInReq.user = {
        id: user.id,
        email: user.email ?? undefined,
        name: user.name ?? undefined,
      };
      req.runnerUserId = user.id;
      req.runnerJti = decoded.jti;
      return { kind: 'ok' };
    }
  } catch {
    // Not a valid runner token - fall through to the session check
  }

  return { kind: 'not-runner' };
}

/** What the local edition answers a request it cannot authenticate. */
interface LocalAuthRefusal {
  readonly kind: 'refused';
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const LOCAL_NOT_SIGNED_IN: LocalAuthRefusal = {
  kind: 'refused',
  status: 401,
  body: {
    status: 'error',
    message:
      'Not signed in to this local Harbor. The CLI signs in with the install secret (POST /v1/auth/local-token); the browser gets in through the link `harbor ui` opens.',
  },
};

/**
 * The local edition's whole sign-in check (`HARBOR_EDITION=local`).
 *
 * Two credentials, and nothing
 * else signs a request in:
 * - a runner token from `POST /v1/auth/local-token` (the CLI, hooks, MCP), or
 * - the browser session cookie from the one-time link, and only together with
 *   `x-harbor-client: web` (see `lib/auth/local-session.ts` for why).
 *
 * Sets `req.user` as the runner path does. There is no session fallback.
 */
export async function authenticateLocalRequest(
  req: Request
): Promise<{ readonly kind: 'ok' } | LocalAuthRefusal> {
  const runner = await tryRunnerToken(req);
  switch (runner.kind) {
    case 'ok':
      return { kind: 'ok' };
    case 'not-runner':
      break;
  }

  const session = readCookie(req.headers.cookie, LOCAL_SESSION_COOKIE);
  if (!session) return LOCAL_NOT_SIGNED_IN;
  if (req.get(LOCAL_WEB_CLIENT_HEADER) !== LOCAL_WEB_CLIENT_VALUE) {
    return {
      kind: 'refused',
      status: 401,
      body: {
        status: 'error',
        message: `The browser session counts only with the ${LOCAL_WEB_CLIENT_HEADER}: ${LOCAL_WEB_CLIENT_VALUE} header, so a page on another origin cannot use it.`,
      },
    };
  }
  const user = await verifyLocalSession(
    session,
    req.get(LOCAL_SESSION_KEY_HEADER)
  );
  if (!user) return LOCAL_NOT_SIGNED_IN;

  const signedInReq = req as SignedInRequest;
  signedInReq.user = {
    id: user.id,
    email: user.email ?? undefined,
    name: user.name ?? undefined,
  };
  return { kind: 'ok' };
}

/**
 * Authentication for API requests: the runner token or the browser session.
 *
 * `localEditionGate` has already signed the request in (or refused it) before
 * any router ran; this checks again so a route mounted past the gate's reach
 * can never go through unauthenticated.
 */
export const apiAuthMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if ((req as SignedInRequest).user) {
    next();
    return;
  }
  const outcome = await authenticateLocalRequest(req);
  if (outcome.kind === 'ok') {
    next();
    return;
  }
  res.status(outcome.status).json(outcome.body);
};
