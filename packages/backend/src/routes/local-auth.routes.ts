import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { Request, Response, Router } from 'express';

import { localWebOrigins } from '@/config/local-web-origin';
import {
  LOCAL_SESSION_COOKIE,
  LOCAL_SESSION_KEY_FRAGMENT,
  LOCAL_SESSION_MAX_AGE_S,
  newLocalSessionKey,
  signLocalSession,
} from '@/lib/auth/local-session';
import { mintRunnerToken } from '@/lib/auth/mint-runner-token';
import logger from '@/lib/utils/logger';
import { emptyBodySchema } from '@/lib/validations/common.validation';
import {
  localSessionQuerySchema,
  localTokenBodySchema,
} from '@/lib/validations/local-auth.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { turnOnLocalWebPage } from '@/middleware/local-web-app';
import { tokenExchangeLimiter } from '@/middleware/security';
import type { SignedInRequest } from '@/middleware/signed-in-request';
import { findLocalUser } from '@/services/local-edition/local-identity';

/**
 * The local edition's sign-in, with no login screen (`HARBOR_EDITION=local`).
 *
 * Mounted at `/v1/auth` only in local mode.
 *
 * - `POST /local-token` `{ secret }`: the install secret
 *   (`HARBOR_INSTALL_SECRET`, written by the installer to `~/.harbor`, mode
 *   0600) for a normal runner token. Everything after it (MCP token mint,
 *   refresh, revoke) is the shared code unchanged.
 * - `POST /local-browser-link` (runner token): a one-time link for the browser.
 *   Asking for one is the person asking for the page, so it turns the page on
 *   (`middleware/local-web-app.ts`).
 * - `GET /local-session?code=`: spends the link, sets the session cookie and
 *   sends the browser on to the web app with the session key in the URL
 *   fragment (`lib/auth/local-session.ts` says why the cookie needs it).
 * - `POST /local-sign-out` (the cookie): clears it. The page cannot, as the
 *   cookie is HttpOnly.
 */

const router = Router();

/** How long a browser link works. The CLI opens it at once. */
const LOCAL_BROWSER_LINK_TTL_MS = 60_000;

/** One-time codes, in memory: one backend process serves a local install. */
const browserCodes = new Map<string, { userId: string; expiresAt: number }>();

const sweepExpired = (now: number): void => {
  for (const [code, entry] of browserCodes) {
    if (entry.expiresAt <= now) browserCodes.delete(code);
  }
};

/** Constant-time, and the same length whatever the caller sent. */
function secretMatches(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

router.post(
  '/local-token',
  tokenExchangeLimiter,
  validateSchema(localTokenBodySchema, 'body'),
  async (req: Request, res: Response) => {
    const expected = process.env.HARBOR_INSTALL_SECRET;
    if (!expected) {
      // `config/env.ts` refuses to boot local mode without it.
      logger.error('[local-auth] HARBOR_INSTALL_SECRET is not set');
      res.status(500).json({ error: 'Server configuration error' });
      return;
    }
    const given = (req.body as { secret?: unknown } | undefined)?.secret;
    if (typeof given !== 'string' || !secretMatches(given, expected)) {
      res.status(401).json({
        error:
          'Wrong install secret. The CLI reads it from ~/.harbor; reinstalling writes a new one.',
      });
      return;
    }
    const user = await findLocalUser();
    if (!user || user.isBlocked) {
      res.status(500).json({ error: 'The local user is missing' });
      return;
    }
    try {
      const { token, jti, expiresIn } = mintRunnerToken(user);
      logger.info(
        `[local-auth] runner token issued for the local user (jti: ${jti.slice(0, 8)}...)`
      );
      res.json({ token, expiresIn });
    } catch (error) {
      logger.error('[local-auth] mint failed', { error });
      res.status(500).json({ error: 'Server configuration error' });
    }
  }
);

router.post(
  '/local-browser-link',
  validateSchema(emptyBodySchema, 'body'),
  (req: Request, res: Response) => {
    // `localEditionGate` signed the caller in; only the local user exists.
    const userId = (req as SignedInRequest).user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Not signed in' });
      return;
    }
    turnOnLocalWebPage();
    const now = Date.now();
    sweepExpired(now);
    const code = randomBytes(32).toString('base64url');
    browserCodes.set(code, {
      userId,
      expiresAt: now + LOCAL_BROWSER_LINK_TTL_MS,
    });
    // The gate allowed only a loopback Host, so this names this machine.
    const url = `${req.protocol}://${req.get('host')}/v1/auth/local-session?code=${code}`;
    res.json({ url, expiresInMs: LOCAL_BROWSER_LINK_TTL_MS });
  }
);

router.get(
  '/local-session',
  validateSchema(localSessionQuerySchema, 'query'),
  (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const entry = browserCodes.get(code);
    // Spent on first sight, valid or not, so a code cannot be tried twice.
    browserCodes.delete(code);
    if (!entry || entry.expiresAt <= Date.now()) {
      res
        .status(401)
        .type('text/plain')
        .send(
          'This sign-in link has expired or was already used. Run `harbor open` again.'
        );
      return;
    }
    const key = newLocalSessionKey();
    res.cookie(LOCAL_SESSION_COOKIE, signLocalSession(entry.userId, key), {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      maxAge: LOCAL_SESSION_MAX_AGE_S * 1000,
      // Plain http on loopback. `secure` would make the browser drop it.
      secure: false,
    });
    // The fragment stays in the browser: no server, this one included, sees it.
    res.redirect(
      303,
      `${localWebOrigins()[0]}/#${LOCAL_SESSION_KEY_FRAGMENT}=${key}`
    );
  }
);

router.post(
  '/local-sign-out',
  validateSchema(emptyBodySchema, 'body'),
  (_req: Request, res: Response) => {
    // Same attributes as when it was set, or the browser keeps the old one.
    res.clearCookie(LOCAL_SESSION_COOKIE, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      secure: false,
    });
    res.status(204).end();
  }
);

/** For tests: forget every pending browser link. */
export function resetLocalBrowserCodes(): void {
  browserCodes.clear();
}

export default router;
