import { z } from 'zod';

import { entityId } from './common.validation';

/**
 * The WIRE half of the multi-target scope rule.
 *
 * The validator is a writer of reach, and it was the one nobody counted.
 * `validateSchema` does `req[type] = result.data`, and a zod object strips what
 * it does not declare - so a schema that never mentions `spaceIds` does not
 * ignore the field, it deletes it. Measured before this file existed: the
 * skill drawer has sent `{scopeLevel:'PROJECT', spaceIds:[…]}` for a while, and
 * every one of those writes lost its targets here, one layer before any code
 * that could have logged it.
 *
 * So the rule lives in ONE place per layer and each layer names the others:
 * `services/scope-tags.ts` holds the write/read halves inside the graph,
 * `lib/authz/scope-targets.ts` holds the permission half, and this file holds
 * the wire half. A sixth copy is how the count went from three to five in two
 * slices.
 */

/**
 * The set of Spaces an atom targets.
 *
 * No cap, deliberately: the same call as for scope tags. A
 * workspace with forty Spaces may legitimately target forty, and a cap here
 * would either 400 a legitimate write or (worse, if it truncated) reproduce
 * exactly the silent reach loss this wave deletes. The array is bounded by the
 * number of Spaces in the workspace, which the FK check bounds again.
 */
export const spaceIdsSchema = z.array(entityId());

interface ScopeTargetInput {
  scopeLevel?: string;
  spaceId?: string | null;
  spaceIds?: string[];
}

/**
 * PROJECT scope needs at least one target, from either field.
 *
 * `spaceId` stays accepted - it is what every existing client sends and
 * what the CLI bundle and the connectors still write. `normalizeConventionScope`
 * / `readScopeTargets` fold the two into one set on the far side; this only
 * refuses the shape that cannot mean anything (PROJECT, no target at all).
 */
export function refineSpaceTargets(
  data: ScopeTargetInput,
  ctx: z.RefinementCtx
): void {
  if (data.scopeLevel !== 'PROJECT') return;
  if (data.spaceId) return;
  if (data.spaceIds && data.spaceIds.length > 0) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: 'At least one space is required for PROJECT scope',
    path: ['spaceIds'],
  });
}
