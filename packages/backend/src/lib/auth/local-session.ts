import { createHash, randomBytes, timingSafeEqual } from 'crypto';

import jwt from 'jsonwebtoken';

import { prisma } from '@/lib/utils/db';

/**
 * The local edition's browser session: a cookie the one-time link sets.
 *
 * The CLI opens
 * `GET /v1/auth/local-session?code=…`; the backend answers with this cookie
 * and sends the browser on to the web app. HttpOnly, so page scripts cannot
 * read it, and SameSite=Strict, so another site's page does not send it.
 *
 * SameSite does not stop a page on ANOTHER LOCAL PORT: `localhost:3001` and
 * `localhost:4100` are the same site. That is why the cookie counts only with
 * the {@link LOCAL_WEB_CLIENT_HEADER} header: a page on another origin cannot
 * add a custom header without a CORS preflight, which the gate refuses, and an
 * `<img>` or a form cannot add one at all.
 *
 * Nor does it stop a SERVER on another local port: cookies are not bound to
 * a port, so the browser sends this one to `localhost:8080` as well, and
 * whoever runs that server can replay it. So the cookie carries only the hash
 * of a session key ({@link LOCAL_SESSION_KEY_HEADER}). The key reaches the
 * page in the URL fragment, which the browser never sends anywhere, and the
 * page keeps it in its own origin's storage, which another port cannot read.
 * A request counts only with both.
 */
export const LOCAL_SESSION_COOKIE = 'harbor_local_session';
export const LOCAL_WEB_CLIENT_HEADER = 'x-harbor-client';
export const LOCAL_WEB_CLIENT_VALUE = 'web';
export const LOCAL_SESSION_KEY_HEADER = 'x-harbor-session-key';
/** The fragment parameter the sign-in redirect hands the key to the page in. */
export const LOCAL_SESSION_KEY_FRAGMENT = 'harbor-session-key';
/** 30 days. Running `harbor ui` again starts a new one. */
export const LOCAL_SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;

const SESSION_TYPE = 'local-session';

function secret(): string {
  const value = process.env.JWT_SECRET;
  if (!value) throw new Error('JWT_SECRET not configured');
  return value;
}

/** A new session key: 256 random bits, URL-safe. */
export function newLocalSessionKey(): string {
  return randomBytes(32).toString('base64url');
}

function keyHash(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

/** The session cookie for `userId`, bound to `key` by its hash. */
export function signLocalSession(userId: string, key: string): string {
  return jwt.sign(
    {
      sub: userId,
      type: SESSION_TYPE,
      kh: keyHash(key).toString('base64url'),
    },
    secret(),
    { algorithm: 'HS256', expiresIn: LOCAL_SESSION_MAX_AGE_S }
  );
}

function keyMatches(key: string | undefined, hash: unknown): boolean {
  if (!key || typeof hash !== 'string') return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = keyHash(key);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Who a valid session cookie signs in. */
export interface LocalSessionUser {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
}

/**
 * The user a session cookie signs in, or null: a bad or expired cookie, a
 * missing or wrong session key, a missing user, or a blocked one (every
 * bearer checks for a blocked user).
 */
export async function verifyLocalSession(
  token: string,
  key: string | undefined
): Promise<LocalSessionUser | null> {
  let userId: string;
  try {
    const decoded = jwt.verify(token, secret(), { algorithms: ['HS256'] }) as {
      sub?: unknown;
      type?: unknown;
      kh?: unknown;
    };
    if (decoded.type !== SESSION_TYPE || typeof decoded.sub !== 'string') {
      return null;
    }
    if (!keyMatches(key, decoded.kh)) return null;
    userId = decoded.sub;
  } catch {
    return null;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true, isBlocked: true },
  });
  if (!user || user.isBlocked) return null;
  return { id: user.id, email: user.email, name: user.name };
}

/** Read one cookie from the raw header. The gate runs before `cookie-parser`. */
export function readCookie(
  header: string | undefined,
  name: string
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}
