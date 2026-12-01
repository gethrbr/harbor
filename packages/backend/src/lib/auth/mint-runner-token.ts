import { randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';

/** A runner token lasts 7 days; `/auth/runner-token/refresh` rotates it. */
export const RUNNER_TOKEN_EXPIRY = '7d';

interface RunnerTokenSubject {
  id: string;
  email: string;
  name: string | null;
}

interface MintedRunnerToken {
  token: string;
  jti: string;
  expiresIn: typeof RUNNER_TOKEN_EXPIRY;
}

/**
 * Sign the runner token the CLI, the hooks and the MCP proxy carry.
 *
 * The local edition's install secret mints it (`routes/local-auth.routes.ts`).
 * `apiAuthMiddleware` and `runnerAuthMiddleware` accept exactly this shape.
 *
 * `auth_time` is the moment the person proved who they are. The refresh route
 * keeps it across rotations and refuses past the 90-day cap.
 *
 * Throws when `JWT_SECRET` is unset; callers answer 500.
 */
export function mintRunnerToken(user: RunnerTokenSubject): MintedRunnerToken {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET not configured');
  }
  const jti = randomUUID();
  const token = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      name: user.name ?? undefined,
      type: 'runner',
      jti,
      auth_time: Math.floor(Date.now() / 1000),
    },
    jwtSecret,
    { expiresIn: RUNNER_TOKEN_EXPIRY, algorithm: 'HS256' }
  );
  return { token, jti, expiresIn: RUNNER_TOKEN_EXPIRY };
}
