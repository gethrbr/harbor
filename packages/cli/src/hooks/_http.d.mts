// Types for the direct import of this hook's functions in
// `__tests__/hook-http.test.ts`. The hook is hand-written JavaScript
// (see tsconfig.hooks.json); this file is type-only, never emitted, never
// shipped: the hooks build includes `.mjs` alone and `files` ships `hooks/`.

export interface HttpAnswer {
  status: number;
  body: unknown;
}

export interface PostAnswer extends HttpAnswer {
  headers: Headers;
}

export function authApiIsTrusted(auth: { apiUrl?: unknown }, ownHome?: boolean): boolean;
/** GET with one 401 heal and replay. Null on a transport failure; never throws. */
export function getJson(url: string, authHeader: string, timeoutMs?: number): Promise<HttpAnswer | null>;
export function getJsonRaw(url: string, authHeader: string, timeoutMs?: number): Promise<HttpAnswer | null>;
/** POST with one 401 heal and replay. The body is parsed only on a 200. */
export function postJson(url: string, authHeader: string, body: unknown, timeoutMs?: number): Promise<PostAnswer | null>;
export function postJsonOnce(url: string, authHeader: string, body: unknown, timeoutMs?: number): Promise<PostAnswer | null>;
/** Why the last `postJsonOnce` returned null: `timeout`, an error code, or `network`. */
export function lastRequestFailureReason(): string;
