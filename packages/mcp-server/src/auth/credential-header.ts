// Which credential a request carries: `Authorization`, or a key in
// `X-API-Key`. The rate limiter keys on it, so one key shares one bucket
// whichever header it rode in.

import type { IncomingHttpHeaders } from 'node:http';

export const API_KEY_HEADER = 'x-api-key';

/**
 * The `X-API-Key` value to use as the bearer, or `undefined` when the request
 * has an `Authorization` header (which wins) or no usable key.
 *
 * A repeated header (`string[]`) is not a key: a client sends one.
 */
export function readApiKey(headers: IncomingHttpHeaders): string | undefined {
  if (headers.authorization) return undefined;
  const raw = headers[API_KEY_HEADER];
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

/**
 * The credential a request carries, written as an `Authorization` value:
 * the header itself, else `Bearer <X-API-Key>`. The rate limiter keys on this,
 * so the same key sent in either header shares one bucket.
 */
export function bearerCredential(headers: IncomingHttpHeaders): string | undefined {
  if (headers.authorization) return headers.authorization;
  const apiKey = readApiKey(headers);
  return apiKey === undefined ? undefined : `Bearer ${apiKey}`;
}
