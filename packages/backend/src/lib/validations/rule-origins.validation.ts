import { z } from 'zod';

/** At most this many rules in one `?conventionIds=` ask. */
export const RULE_ORIGINS_IDS_MAX = 200;

/**
 * `?conventionIds=a,b`: the rules whose origin chat is asked for, comma
 * separated. Each must look like an id; a bound on count is the rest.
 */
export const ruleOriginsQuerySchema = z.object({
  conventionIds: z
    .string()
    .transform((raw) => [
      ...new Set(
        raw
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id !== '')
      ),
    ])
    .pipe(
      z
        .array(
          z
            .string()
            .max(64)
            .regex(/^[A-Za-z0-9_-]+$/, 'Invalid rule ID')
        )
        .min(1, 'Name at least one rule id')
        .max(RULE_ORIGINS_IDS_MAX, `At most ${RULE_ORIGINS_IDS_MAX} rule ids`)
    ),
});
