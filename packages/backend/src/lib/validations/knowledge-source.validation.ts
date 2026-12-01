import { z } from 'zod';

import {
  MAX_SOURCE_CONTENT_CHARS,
  MAX_SOURCE_URL_CHARS,
} from '@/lib/constants/knowledge-source';

import { entityId } from './common.validation';

export const workspaceParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const sourceIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  sourceId: entityId('Invalid source ID'),
});

/**
 * A page Harbor can fetch: http(s) only. This was any string up to 2000
 * characters, so a typo was accepted, failed in the background fetch, and went
 * round the retry loop five times before anyone saw why.
 */
const webAddress = z
  .string()
  .trim()
  .max(
    MAX_SOURCE_URL_CHARS,
    `URL must be at most ${MAX_SOURCE_URL_CHARS} characters`
  )
  .url('Enter a full web address, starting with https://')
  .refine((value) => /^https?:\/\//i.test(value), {
    message: 'Only http and https addresses can be read',
  });

export const createKnowledgeSourceSchema = z
  .object({
    name: z
      .string()
      .min(5, 'Name must be at least 5 characters')
      .max(100, 'Name must be at most 100 characters'),
    sourceType: z.enum(['FILE', 'URL']),
    // Same ceiling the upload path truncates at - one constant, because they
    // were the same number written twice and only a comment kept them equal.
    content: z
      .string()
      .max(
        MAX_SOURCE_CONTENT_CHARS,
        `Content must be at most ${MAX_SOURCE_CONTENT_CHARS} characters`
      )
      .optional(),
    url: webAddress.optional(),
    tags: z
      .array(z.string().max(50, 'Tag must be at most 50 characters'))
      .max(10, 'Maximum 10 tags allowed')
      .optional(),
    // WHERE this was dropped. The server derives
    // `scopeLevel` from it (resolveDropScope); there is deliberately no
    // `scopeLevel` field here, so a client cannot widen its own reach.
    spaceId: entityId().optional(),
    // DELETE DOCS (D-1): `folderId` is REJECTED, not removed. `validateSchema`
    // STRIPS undeclared body fields, so deleting this key outright would let a
    // folder-only drop fall silently through `resolveDropScope` to the
    // workspace-root arm and publish a space-scoped file WORKSPACE-WIDE.
    // `z.never()` turns that same request into a 400.
    folderId: z.never().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.sourceType === 'FILE' && !data.content) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'content is required for FILE sources',
        path: ['content'],
      });
    }
    if (data.sourceType === 'URL' && !data.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'url is required for URL sources',
        path: ['url'],
      });
    }
  });

/**
 * "Every page under this address". No
 * `name`: each page is named after its own title.
 */
export const createKnowledgeSiteSchema = z.object({
  url: webAddress,
  tags: z
    .array(z.string().max(50, 'Tag must be at most 50 characters'))
    .max(9, 'Maximum 9 tags allowed: the site adds its own')
    .optional(),
  // The drop target; see `createKnowledgeSourceSchema`.
  spaceId: entityId().optional(),
  // D-1: rejected, not stripped; see `createKnowledgeSourceSchema`.
  folderId: z.never().optional(),
});

// Upload body arrives as multipart form fields (strings), alongside the file
// itself. Name is optional here - the controller falls back to the filename.
// Tags arrive as a single comma-separated string and are split server-side.
export const uploadKnowledgeSourceBodySchema = z.object({
  name: z.string().max(100, 'Name must be at most 100 characters').optional(),
  tags: z.string().max(550, 'Tags string is too long').optional(),
  // The drop target, same contract as the JSON create path. Multipart
  // sends these as strings; empty strings mean "the workspace root", which is
  // what an untouched FormData field looks like.
  spaceId: entityId().optional().or(z.literal('')),
  // D-1 - see the JSON create path above. Multipart sends an untouched field as
  // '', which must still be accepted as "no folder"; anything else is a 400.
  folderId: z.literal('').optional(),
});

export const updateKnowledgeSourceSchema = z.object({
  name: z.string().min(5).max(100).optional(),
  tags: z.array(z.string().max(50)).max(10).optional(),
  status: z.enum(['ACTIVE', 'PAUSED']).optional(),
  /**
   * The body, editable - a published document is a living file, and the only
   * way to fix a line in it was to delete the source and lose its destinations.
   *
   * Capped at the SAME ceiling ingest uses (`MAX_SOURCE_CONTENT_CHARS`), not
   * a larger one: `contentTruncatedAt` is computed from the stored length, so an
   * edit allowed past the cap would make a document that reads as un-truncated
   * while publishing more than any ingested one ever could.
   * Empty string is rejected rather than treated as a clear - the publish
   * body IS this column, and a document with no text is a destination that can
   * never open a pull request. Removing a document is its own verb.
   */
  content: z
    .string()
    .min(1, 'A document cannot be emptied; remove it instead')
    .max(
      MAX_SOURCE_CONTENT_CHARS,
      `Content must be at most ${MAX_SOURCE_CONTENT_CHARS} characters`
    )
    .optional(),
});

export const listKnowledgeSourcesQuerySchema = z.object({
  status: z.enum(['ACTIVE', 'PAUSED', 'ERROR']).optional(),
  spaceId: entityId().optional(),
});
