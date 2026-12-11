/**
 * Common Validation Schemas
 *
 * Reusable Zod schemas for the identifiers we store.
 * Use these schemas throughout the application to ensure consistent validation.
 */

import { z } from 'zod';

/**
 * UUID v4 regex pattern
 */
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * CUID regex pattern (used by Prisma)
 * CUIDs are 25 characters long and start with 'c'
 */
const CUID_REGEX = /^c[a-z0-9]{24}$/;

/**
 * CUID2 regex pattern (newer version)
 * CUID2s are variable length (default 24 chars) alphanumeric
 */
const CUID2_REGEX = /^[a-z0-9]{21,}$/;

/**
 * object-store key validation - prevents path traversal
 */
const STORE_KEY_SAFE_REGEX = /^[a-zA-Z0-9\-_/.]+$/;

/**
 * `entityIdSchema` wearing the caller's own message.
 *
 * An id we minted is not one shape: Prisma's `@default(cuid())` writes a
 * 25-char cuid v1, while seeded rows (`scripts/demo/build-workspace.ts`) use
 * `createId()` from `@paralleldrive/cuid2`, 24 chars and rarely starting with
 * `c`. A `z.string().cuid()` would reject those real rows.
 *
 * This is not a loosened guard. The format never carried the authorisation:
 * every service re-reads the id scoped to the workspace before it writes.
 *
 * Use this for the id of anything we store, not `z.string().cuid()`.
 */
export const entityId = (message = 'Invalid ID'): z.ZodString =>
  z
    .string()
    .min(1, message)
    .refine(
      (val) =>
        UUID_REGEX.test(val) || CUID_REGEX.test(val) || CUID2_REGEX.test(val),
      message
    );

// ============ Validation Helper Functions ============

/**
 * Validate safe file key (no path traversal)
 */
export function isValidSafeFileKey(value: string): boolean {
  if (!value || value.length > 1024) return false;
  if (value.includes('..') || value.includes('//')) return false;
  return STORE_KEY_SAFE_REGEX.test(value);
}

/**
 * A body with nothing in it, for a route whose only input is its token or its
 * cookie. Clients send `{}` or no body at all, which the JSON parser also
 * reads as `{}`; any field is refused, since nothing would read it.
 */
export const emptyBodySchema = z.object({}).strict();

/** A query string with nothing in it, for a route that reads none. */
export const emptyQuerySchema = z.object({}).strict();
