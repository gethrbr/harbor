/**
 * The browser origin of the local edition's web app (`HARBOR_WEB_ORIGIN`).
 *
 * The only Origin `localEditionGate` and CORS let through in local mode
 * and where the one-time browser link lands. A comma
 * list is allowed, for `localhost` and `127.0.0.1` spellings of one app.
 *
 * Its own module with no imports, because `middleware/security.ts` and the gate
 * both need it, and the gate's import chain leads back to `security.ts`.
 */
const DEFAULT_LOCAL_WEB_ORIGIN = 'http://localhost:4100';

export function localWebOrigins(): string[] {
  const configured = process.env.HARBOR_WEB_ORIGIN || DEFAULT_LOCAL_WEB_ORIGIN;
  return configured
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}
