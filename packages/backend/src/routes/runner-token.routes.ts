import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import { NextFunction, Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { emptyBodySchema } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { runnerAuthMiddleware } from '@/middleware/runner-auth.middleware';
import { loginLimiter, runnerTokenRefreshLimiter } from '@/middleware/security';

const router = Router();

const RUNNER_TOKEN_EXPIRY = '7d';
const RUNNER_TOKEN_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** Absolute cap on a runner session before the person must sign in again,
 *  measured from the original sign-in's `auth_time`. Refresh refuses past this. */
const RUNNER_TOKEN_ABSOLUTE_CAP_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * Security: how long a refreshed token keeps working after its child is minted.
 *
 * Every hook is its own process, and two of them can read the same
 * `~/.harbor/auth.json` and refresh the same token before either writes the
 * child back; the daily renewal can race a hook the same way. Both must get a
 * child, or the second machine-local process looks like a thief. Each holds
 * the old token for one request at most: a hook gives up after 4 s and the CLI
 * after 15 s (`REQUEST_TIMEOUT_MS`, `DEFAULT_TIMEOUT_MS`). 30 s is twice the
 * longer of those. It is also the window in which a copied token can still
 * fork undetected.
 */
const RUNNER_REFRESH_GRACE_MS = 30 * 1000;

/** The `code` on the reuse refusal, so a client can tell it from an expiry. */
const RUNNER_REFRESH_REUSED = 'runner_refresh_reused';
const RUNNER_REFRESH_REUSED_MESSAGE =
  "This machine's CLI sign-in was already renewed somewhere else, or its " +
  'renewal was lost on the way back, so Harbor ended it to be safe. Run ' +
  '`harbor login` on this machine to sign in again. If you did not expect ' +
  'this, sign the CLI and agents out everywhere from the Harbor web app.';

/**
 * How many renewals `endChain` follows before it takes where it stopped as the
 * live token. A chain gains one link per renewal, at most one a day from the
 * daily run plus a hook's rare recovery, and ends at 90 days; 500 is far past
 * that, and it bounds a corrupt row pointing back into its own chain.
 */
const CHAIN_WALK_CAP = 500;

/**
 * How many renewals a refresh inside the grace follows to reach the newest
 * token of its chain (`newestRenewal`). A burst of hooks renews a few times in
 * 30 s at most; 5 bounds a corrupt row pointing back into its own chain.
 */
const GRACE_WALK_CAP = 5;

/**
 * Has a runner token jti been revoked?
 *
 * A row takes effect at its `createdAt`. `/revoke` writes it now; a refresh
 * writes it {@link RUNNER_REFRESH_GRACE_MS} ahead, so the rotated token keeps
 * working until then and stops on its own, in every task and across a restart.
 */
export async function isRunnerTokenRevoked(jti: string): Promise<boolean> {
  const revoked = await prisma.revokedRunnerToken.findUnique({
    where: { jti },
  });
  return !!revoked && revoked.createdAt.getTime() <= Date.now();
}

/**
 * POST /auth/revoke-runner-token
 *
 * Revokes the current runner token by blacklisting its jti.
 * Requires a valid runner token in the Authorization header.
 */
router.post(
  '/revoke',
  loginLimiter,
  validateSchema(emptyBodySchema, 'body'),
  async (req: Request, res: Response) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Bearer token required' });
        return;
      }

      const token = authHeader.slice(7);
      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        res.status(500).json({ error: 'Server configuration error' });
        return;
      }

      const decoded = jwt.verify(token, jwtSecret, {
        algorithms: ['HS256'],
      }) as {
        sub?: string;
        type?: string;
        jti?: string;
      };

      if (!decoded.sub || decoded.type !== 'runner') {
        res.status(401).json({ error: 'Invalid runner token' });
        return;
      }

      if (decoded.jti) {
        // `createdAt: now` replaces a pending rotation row, so revoking a token
        // inside its refresh grace ends it at once rather than 30 s later.
        const now = new Date();
        await prisma.revokedRunnerToken.upsert({
          where: { jti: decoded.jti },
          update: { createdAt: now },
          create: {
            jti: decoded.jti,
            createdAt: now,
            expiresAt: new Date(Date.now() + RUNNER_TOKEN_MAX_MS),
          },
        });
        logger.info(
          `Runner token revoked for user ${decoded.sub} (jti: ${decoded.jti.slice(0, 8)}...)`
        );
      }

      res.json({ revoked: true });
    } catch {
      res.status(401).json({ error: 'Invalid token' });
    }
  }
);

interface RefreshClaims {
  sub?: string;
  type?: string;
  email?: string;
  name?: string;
  jti?: string;
  auth_time?: number;
  iat?: number;
}

/**
 * End one sign-in's chain of renewals, starting at the child of a consumed token.
 *
 * Follows `childJti` to the first jti with no row, which is the token still in
 * use, and revokes it now. Rows passed on the way that are still inside their
 * grace end now too. Stops early at a row with no child: that link was already
 * ended (`harbor logout`, or a reuse), and nothing past it is live.
 * Returns the jti it revoked.
 */
async function endChain(firstChildJti: string): Promise<string> {
  const now = new Date();
  const passed: string[] = [];
  let jti = firstChildJti;
  for (let hop = 0; hop < CHAIN_WALK_CAP; hop += 1) {
    const row = await prisma.revokedRunnerToken.findUnique({
      where: { jti },
      select: { childJti: true },
    });
    if (!row) break;
    passed.push(jti);
    if (!row.childJti) break;
    jti = row.childJti;
  }

  if (passed.length > 0) {
    await prisma.revokedRunnerToken.updateMany({
      where: { jti: { in: passed }, createdAt: { gt: now } },
      data: { createdAt: now },
    });
  }
  await prisma.revokedRunnerToken.upsert({
    where: { jti },
    update: {},
    create: {
      jti,
      createdAt: now,
      expiresAt: new Date(now.getTime() + RUNNER_TOKEN_MAX_MS),
    },
  });
  return jti;
}

/**
 * Security: the newest renewal on a chain, starting at `jti`, for a refresh of a
 * token inside its grace.
 *
 * A burst of hooks can renew twice before a third has read the file: H1 renews
 * T to X, H2 renews X to Y, and H3, which read T earlier, then refreshes T
 * inside T's grace. Handing H3 X put a renewed token back on disk over Y, and
 * the next renewal of X, past X's grace, read as reuse and ended the chain. So
 * every racer gets the newest token instead, and they all land on Y.
 *
 * Follows `childJti` to the first jti with no row, which is the one in use. A
 * row with no child stops the walk where it is: that link was ended (`harbor
 * logout`, or a reuse), so the jti handed out is revoked already and its token
 * is refused on first use, like the rest of an ended chain. At
 * {@link GRACE_WALK_CAP} it hands out where it stopped.
 */
async function newestRenewal(
  tx: Prisma.TransactionClient,
  jti: string
): Promise<string> {
  let newest = jti;
  for (let hop = 0; hop < GRACE_WALK_CAP; hop += 1) {
    const row = await tx.revokedRunnerToken.findUnique({
      where: { jti: newest },
      select: { childJti: true },
    });
    if (!row?.childJti) break;
    newest = row.childJti;
  }
  return newest;
}

/**
 * Prisma's unique-constraint violation: another write took the key first. Read
 * by its code, as `staging.service.ts` does, so this module loads no Prisma
 * runtime of its own (importing `@prisma/client` runs its dotenv side effect).
 */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Security: a refresh of a token that was already renewed, after its grace,
 * means two holders of one sign-in: a copy, or this machine's own renewal that
 * never reached it (a response lost after the hook's 4 s timeout, a renewal
 * written over by a stale copy). We cannot tell which, so that sign-in's chain
 * is ended (`endChain`) and the machine must sign in again, which only the
 * person can do. Every other sign-in on the account, on this machine's other
 * agents' keys or on other machines, is left alone: ending them all would turn
 * one slow response into "signed out everywhere".
 *
 * A row with no `childJti` (`harbor logout`, or written before the column
 * existed) has no chain to walk, so it goes on to the middleware for a plain
 * 401 for that token alone.
 *
 * Runs before `runnerAuthMiddleware`, because that middleware refuses a revoked
 * jti before anything else and the reuse would read as a plain revoke. It acts
 * only when the token is genuine, its renewal took effect, its owner is not
 * blocked and has not signed agents out since, and the token is not key-bound.
 */
async function endChainOnReusedRefresh(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const jwtSecret = process.env.JWT_SECRET;
  const authHeader = req.headers.authorization;
  if (!jwtSecret || !authHeader?.startsWith('Bearer ')) {
    next();
    return;
  }

  let claims: RefreshClaims;
  try {
    claims = jwt.verify(authHeader.slice(7), jwtSecret, {
      algorithms: ['HS256'],
    }) as RefreshClaims;
  } catch {
    next();
    return;
  }
  if (claims.type !== 'runner' || !claims.sub || !claims.jti) {
    next();
    return;
  }

  try {
    const consumed = await prisma.revokedRunnerToken.findUnique({
      where: { jti: claims.jti },
      select: { createdAt: true, childJti: true },
    });
    if (!consumed?.childJti || consumed.createdAt.getTime() > Date.now()) {
      next();
      return;
    }
    const owner = await prisma.user.findUnique({
      where: { id: claims.sub },
      select: { isBlocked: true },
    });
    if (!owner || owner.isBlocked) {
      next();
      return;
    }

    const ended = await endChain(consumed.childJti);
    logger.warn(
      `Runner refresh REUSED for user ${claims.sub} (jti: ${claims.jti.slice(0, 8)}...): ended its chain at ${ended.slice(0, 8)}...`
    );
    res.status(401).json({
      error: RUNNER_REFRESH_REUSED_MESSAGE,
      code: RUNNER_REFRESH_REUSED,
    });
  } catch (err) {
    logger.error('Runner refresh reuse check failed:', err);
    res.status(503).setHeader('Retry-After', '2');
    res.json({ error: 'Authentication temporarily unavailable' });
  }
}

/**
 * POST /auth/runner-token/refresh
 *
 * Rotates a still-valid runner JWT for a fresh 7-day one without signing in
 * again. `runnerAuthMiddleware` authenticates the incoming token (HS256
 * verify, type:'runner', jti revocation, user-exists/not-blocked). The
 * handler then:
 *   - enforces the 90-day absolute cap measured from the original sign-in's
 *     `auth_time` (legacy tokens minted before this field fall back to `iat`),
 *   - writes the old jti's revocation, effective after the grace, with the
 *     child's jti on it, in the same transaction that reads the user the child
 *     is minted for, and only then signs the child: a refresh that could not
 *     record the revocation returns no token,
 *   - mints a new token preserving `auth_time`.
 *
 * Security: the revocation is stored, not timed in memory, so a restart cannot
 * lose it. A refresh after the grace reaches `endChainOnReusedRefresh`.
 */
router.post(
  '/refresh',
  runnerTokenRefreshLimiter,
  endChainOnReusedRefresh,
  runnerAuthMiddleware,
  // After the token checks, so a reused refresh still ends its chain
  // whatever body it came with.
  validateSchema(emptyBodySchema, 'body'),
  async (req: Request, res: Response) => {
    try {
      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        res.status(500).json({ error: 'Server configuration error' });
        return;
      }

      // The middleware already verified this token; re-read the payload for the
      // fields it doesn't surface (auth_time, email/name fallback).
      const token = req.headers.authorization!.slice(7);
      const decoded = jwt.verify(token, jwtSecret, {
        algorithms: ['HS256'],
      }) as RefreshClaims;

      const userId = req.runnerUserId!;
      const oldJti = req.runnerJti;

      // Absolute-session cap from the original sign-in. Legacy tokens
      // (minted before auth_time existed) anchor on `iat`.
      const authTime = decoded.auth_time ?? decoded.iat;
      if (
        authTime &&
        Date.now() - authTime * 1000 > RUNNER_TOKEN_ABSOLUTE_CAP_MS
      ) {
        res.status(401).json({ error: 'Re-authentication required' });
        return;
      }

      const rotate = (): Promise<{ token: string; jti: string } | null> =>
        prisma.$transaction(async (tx) => {
          // Fresh user data for the new token (also re-confirms existence,
          // though the middleware's gate already did).
          const user = await tx.user.findUnique({
            where: { id: userId },
            select: { id: true, email: true, name: true },
          });
          if (!user) return null;

          // `update: {}`: a second refresh inside the grace must not push the
          // first one's deadline later, or racing refreshes would extend it. It
          // gets the chain's newest token back instead of a new one, so hooks
          // of one machine racing a renewal stay ONE chain, which a later
          // reuse can end whole.
          let jti: string = randomUUID();
          if (oldJti) {
            const consumed = await tx.revokedRunnerToken.upsert({
              where: { jti: oldJti },
              update: {},
              create: {
                jti: oldJti,
                createdAt: new Date(Date.now() + RUNNER_REFRESH_GRACE_MS),
                expiresAt: new Date(Date.now() + RUNNER_TOKEN_MAX_MS),
                childJti: jti,
              },
            });
            // A row written by another refresh, not the one just written.
            if (consumed.childJti && consumed.childJti !== jti) {
              jti = await newestRenewal(tx, consumed.childJti);
            }
          }

          const token = jwt.sign(
            {
              sub: user.id,
              email: user.email,
              name: user.name ?? undefined,
              type: 'runner',
              jti,
              auth_time: authTime ?? Math.floor(Date.now() / 1000),
            },
            jwtSecret,
            { expiresIn: RUNNER_TOKEN_EXPIRY, algorithm: 'HS256' }
          );
          return { token, jti };
        });

      // Two refreshes of one token in the same few milliseconds. Prisma can
      // run the upsert as a read, then an insert, so both read no row and the
      // second insert fails on the unique jti (P2002). A 401 here would make a
      // hook record a refusal for an hour. The
      // other refresh won, so its row is there now: run once more, and this one
      // takes the grace path above and gets the same token, one chain. A new
      // transaction, not a catch inside the old one: Postgres refuses every
      // statement after a failed one until the transaction rolls back.
      const minted = await rotate().catch((err: unknown) => {
        if (!isUniqueViolation(err)) throw err;
        return rotate();
      });
      if (!minted) {
        res.status(401).json({ error: 'Re-authentication required' });
        return;
      }

      logger.info(
        `Runner token refreshed for user ${userId} (jti: ${oldJti?.slice(0, 8)}... -> ${minted.jti.slice(0, 8)}...)`
      );
      res.json({ token: minted.token, expiresIn: RUNNER_TOKEN_EXPIRY });
    } catch (err) {
      logger.error('Runner token refresh failed:', err);
      res.status(401).json({ error: 'Authentication failed' });
    }
  }
);

export default router;
