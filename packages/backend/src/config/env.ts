import { z } from 'zod';

/**
 * The variables the core reads.
 */
const envSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    /** `HARBOR_EDITION`: `local`, the only edition this app has (`config/edition.ts`). */
    HARBOR_EDITION: z.literal('local').optional(),
    /**
     * `HARBOR_DATA_DIR`: the local edition's data folder, where knowledge graph
     * atoms and manifests live (`services/storage/local-folder-storage.ts`).
     * Defaults to `.harbor/data` in the home folder.
     */
    HARBOR_DATA_DIR: z.string().min(1).optional(),
    /**
     * `HARBOR_INSTALL_SECRET`: the local edition's only credential. The
     * installer writes a random one to the developer's Harbor folder (mode
     * 0600) and hands it to the app; `POST /v1/auth/local-token` trades it for
     * a runner token. Required in local mode by the refine below. 32+ chars,
     * like the other generated secrets.
     */
    HARBOR_INSTALL_SECRET: z.string().min(32).optional(),
    /**
     * `HARBOR_WEB_ORIGIN`: the local web app's origin, the one browser Origin
     * the local edition answers (`config/local-web-origin.ts`).
     */
    HARBOR_WEB_ORIGIN: z.string().min(1).optional(),
    /**
     * `HARBOR_WEB_DIR`: the local web app's static build, served by the backend
     * on its own origin (`middleware/local-web-app.ts`). Unset in development,
     * where the Vite dev server serves the app.
     */
    HARBOR_WEB_DIR: z.string().min(1).optional(),
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('development'),
    // N18 - raised 16 → 32. JWT_SECRET signs runner (7d) + MCP (≤365d) tokens
    // across two services and was the weakest signing key despite the highest
    // value (CSRF_SECRET already requires 32). Generate with `openssl rand -base64 32`.
    JWT_SECRET: z.string().min(32),
    CSRF_SECRET: z.string().min(32),
    // N19 - CryptoService (lib/utils/crypto.ts, 19 call sites) requires both;
    // absent from the schema meant prod booted green and threw at the FIRST
    // integration-crypto request instead of at boot (CWE-636/1188). Mirror
    // crypto.ts's runtime checks exactly so a working config is never
    // false-rejected: ENCRYPTION_KEY is a scrypt passphrase, ENCRYPTION_SALT
    // must base64-decode to >= 16 bytes. Generate with `openssl rand -base64 32`.
    ENCRYPTION_KEY: z.string().min(16),
    ENCRYPTION_SALT: z
      .string()
      .refine((s) => Buffer.from(s, 'base64').length >= 16, {
        message:
          'ENCRYPTION_SALT must base64-decode to at least 16 bytes (openssl rand -base64 32)',
      }),
    // Fail-fast at service init: in production the MCP server push
    // path is the only way to revoke an MCP JWT within 1 min; without it
    // revocation falls back to the next blacklist-sync poll. Optional in
    // dev/test so local backends can boot without the MCP plane.
    MCP_BASE_URL: z.string().url().optional(),
    // Same 32-character floor as `JWT_SECRET`: this secret gates the
    // mcp-proxy bastion check and the dev harness. A shorter one fails at boot.
    MCP_SECRET: z.string().min(32).optional(),
  })
  .refine(
    (env) =>
      env.HARBOR_EDITION !== 'local' || Boolean(env.HARBOR_INSTALL_SECRET),
    {
      message:
        'HARBOR_INSTALL_SECRET is required when HARBOR_EDITION=local. It is the only credential the local app accepts; the installer generates it.',
      path: ['HARBOR_INSTALL_SECRET'],
    }
  )
  .refine(
    (env) =>
      env.NODE_ENV !== 'production' || (env.MCP_BASE_URL && env.MCP_SECRET),
    {
      message:
        'MCP_BASE_URL and MCP_SECRET are required in production (revocation propagation depends on them)',
      path: ['MCP_BASE_URL'],
    }
  );

/**
 * Checks the environment at boot.
 */
export const validateEnv = (): void => {
  const results = [envSchema.safeParse(process.env)];
  const fieldErrors = results.flatMap((result) =>
    result.success ? [] : [result.error.flatten().fieldErrors]
  );
  if (fieldErrors.length === 0) return;
  console.error(
    'Invalid environment variables:',
    Object.assign({}, ...fieldErrors)
  );
  throw new Error('Invalid environment variables');
};
