/**
 * Request schemas for the sign-in routes under `/v1/auth`: the local edition's
 * own (`routes/local-auth.routes.ts`) and the runner token's
 * (`routes/runner-token.routes.ts`).
 *
 * Small fixed surfaces, so every object is `.strict()`: the CLI, the desktop
 * app and the web app send exactly these fields, and nothing else would be read.
 */

import { z } from 'zod';

/**
 * `POST /auth/local-token`. The install secret is 64 hex characters from the
 * installer, or whatever a developer set as `HARBOR_INSTALL_SECRET` (at least
 * 32 characters, `config/env.ts`). Only its length is bounded here: a wrong
 * secret still gets the route's own 401 and its hint.
 */
export const localTokenBodySchema = z
  .object({
    secret: z.string().min(1).max(1_024),
  })
  .strict();

/**
 * `GET /auth/local-session?code=`. A code is 32 random bytes as base64url
 * (43 characters); the bound leaves room for a longer one later.
 */
export const localSessionQuerySchema = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Invalid sign-in code'),
  })
  .strict();
