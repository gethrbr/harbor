import { z } from 'zod';

/** The most characters a workspace name may have. */
export const WORKSPACE_NAME_MAX = 100;

function workspaceNameLengthProblem(name: string): string | null {
  if (name.length <= WORKSPACE_NAME_MAX) return null;
  return (
    `Workspace names can be at most ${WORKSPACE_NAME_MAX} characters, and this one has ` +
    `${name.length}. Shorten it and try again.`
  );
}

function nameSchema(problemOf: (name: string) => string | null): z.ZodString {
  return z
    .string()
    .min(1, 'Name is required')
    .superRefine((name, ctx) => {
      const problem = problemOf(name);
      if (problem) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      }
    });
}

/**
 * A rename's name: the length only.
 */
export const workspaceRenameSchema = nameSchema(workspaceNameLengthProblem);

const workspaceFieldsSchema = z.object({
  name: workspaceRenameSchema.optional(),
  description: z.string().optional(),
  icon: z.string().optional(),
  // No `image`: the branding upload sets it. The server signs a stored key on
  // the way out, so any key accepted here was a download link.
});

export const updateWorkspaceSchema = workspaceFieldsSchema;

export const getWorkspaceSchema = z.object({
  workspaceId: z
    .string({
      error: 'Workspace ID is required',
    })
    .min(1, 'Workspace ID is required'),
});

// Keep this file to schemas a route mounts. A validator with no route reads as
// a safety feature: nothing fails when its route goes away, and the next reader
// assumes some route enforces it. When you delete a route, delete its schema.
