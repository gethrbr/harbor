import { isValidSafeFileKey } from '@/lib/validations/common.validation';

/**
 * The row a stored `users.avatar` or `workspaces.image` value came from.
 * `userId: null` is a user row we cannot name (`cloud/avatar-urls.ts` sees only the
 * value), and then any user's avatar passes but nothing else does.
 */
export type ImageOwner =
  | { kind: 'user'; userId: string | null }
  | { kind: 'workspace'; workspaceId: string };

/**
 * Turns a stored avatar or logo value into a link the browser can load.
 *
 * The cloud answer is the cloud storage service's `convertToPresignedUrl`, which signs a link
 * for our own keys and hands any other URL back as it is. The local edition
 * has no bucket and no way to upload an image, so {@link LocalImageLinks}
 * answers instead: no link for a key of ours, the value as it is for anything
 * else.
 */
export interface ImageLinks {
  convertToPresignedUrl(
    imageUrl: string | null | undefined,
    owner: ImageOwner | null,
    expiresIn?: number
  ): Promise<string | null>;
}

/**
 * Is this value one of our object keys rather than an outside URL, an emoji
 * or a name? Mirrors the cloud storage service's `toObjectKey`: an `s3://` URI or an object-store HTTPS
 * URL is ours, anything else with a scheme is not, and a bare value is ours
 * only when it has the safe-key characters and a path separator.
 */
export function isStoredObjectKey(value: string): boolean {
  if (/^s3:\/\/[^/]+\/.+$/.test(value)) return true;
  if (
    /^https:\/\/(?:[^./]+\.s3\.[^./]+\.amazonaws\.com|s3\.[^./]+\.amazonaws\.com\/[^/]+)\//.test(
      value
    )
  ) {
    return true;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  if (value.startsWith('/')) return false;
  return isValidSafeFileKey(value) && value.includes('/');
}

/** The local edition's {@link ImageLinks}: our keys get no link yet. */
export class LocalImageLinks implements ImageLinks {
  async convertToPresignedUrl(
    imageUrl: string | null | undefined
  ): Promise<string | null> {
    if (!imageUrl) return null;
    return isStoredObjectKey(imageUrl) ? null : imageUrl;
  }
}
