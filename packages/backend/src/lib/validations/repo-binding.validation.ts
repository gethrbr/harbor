import { z } from 'zod';

import { hasGitRemoteScheme } from '@/utils/origin-url';

import { entityId } from './common.validation';

const MANAGE_SCOPE_LEVELS = ['WORKSPACE', 'PROJECT'] as const;

// Per-binding manage scope. Defaults to WORKSPACE (back-compat with rows
// created before the schema added these columns). PROJECT scope requires the
// matching id.
const manageScopeRefinement = (data: {
  manageScopeLevel?: (typeof MANAGE_SCOPE_LEVELS)[number];
  manageSpaceId?: string | null;
}) => {
  if (data.manageScopeLevel === 'PROJECT' && !data.manageSpaceId) {
    return { ok: false as const, path: 'manageSpaceId' };
  }
  return { ok: true as const };
};

export const repoBindingParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const repoBindingIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  id: entityId('Invalid binding ID'),
});

export const createRepoBindingSchema = z
  .object({
    // Only git transports: this value becomes every viewer's "Open repo" link.
    // The lookup schemas below stay permissive, since
    // a refused scheme can never match a stored row.
    originUrl: z
      .string()
      .min(5, 'Origin URL required')
      .max(500)
      .refine(hasGitRemoteScheme, 'Origin URL must be a git remote address'),
    displayName: z.string().max(200).optional(),
    // The repo binds to a PROJECT (a Space). `null` clears the tie.
    // `validateSchema` replaces req.body with the parsed result, so a field
    // missing here never reaches the controller.
    spaceId: entityId('Invalid space ID').nullable().optional(),
    syncEnabled: z.boolean().optional(),
    manageScopeLevel: z.enum(MANAGE_SCOPE_LEVELS).optional(),
    manageSpaceId: entityId('Invalid space ID').optional(),
  })
  .superRefine((data, ctx) => {
    const r = manageScopeRefinement(data);
    if (!r.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${r.path} required for the chosen manageScopeLevel`,
        path: [r.path],
      });
    }
  });

// Fleet onboarding's bulk-bind endpoint. Reuses the per-item
// schema unchanged rather than a parallel shape, so a single item's rules
// (origin-URL length, manage-scope refinement) never drift from the
// single-create endpoint's.
export const bulkCreateRepoBindingSchema = z.object({
  items: z
    .array(createRepoBindingSchema)
    .min(1, 'At least one item required')
    .max(100, 'At most 100 repos per batch'),
});

export const updateRepoBindingSchema = z
  .object({
    displayName: z.string().max(200).optional(),
    spaceId: entityId('Invalid space ID').nullable().optional(),
    syncEnabled: z.boolean().optional(),
    manageScopeLevel: z.enum(MANAGE_SCOPE_LEVELS).optional(),
    manageSpaceId: entityId('Invalid space ID').nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const r = manageScopeRefinement(data);
    if (!r.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${r.path} required for the chosen manageScopeLevel`,
        path: [r.path],
      });
    }
  });

export const toggleSyncSchema = z.object({
  syncEnabled: z.boolean(),
});

export const resolveQuerySchema = z.object({
  originUrl: z.string().min(5, 'Origin URL required'),
});

export const contextBundleQuerySchema = z.object({
  originUrl: z.string().optional(),
});

/** At most this many files an import; the CLI sends no more. */
export const RULES_IMPORT_MAX_FILES = 10;

/** A file past this is a document, not a rules file; the CLI sends none. */
const RULES_IMPORT_MAX_FILE_CHARS = 64 * 1024;

/**
 * `harbor init`'s rules import (`services/repo-rules-import.service.ts`). The
 * path rule is checked in the service, so a file here that is not an
 * agent-rules file is reported back, not read.
 */
export const importRulesSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        content: z.string().min(1).max(RULES_IMPORT_MAX_FILE_CHARS),
      })
    )
    .min(1)
    .max(RULES_IMPORT_MAX_FILES),
});

// The Space that receives work outside a repo. `null` is
// Off, and the key is required so an empty body cannot read as either.
export const setOutsideReposSchema = z.object({
  spaceId: entityId('Invalid Space ID').nullable(),
});
