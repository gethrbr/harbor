import {
  MAX_LEARNING_BODY_CHARS,
  MIN_LEARNING_BODY_CHARS,
} from '@/lib/constants/learning-body';
import { createAlwaysOnRuleSchema } from '@/lib/validations/always-on.validation';
import {
  createConventionSchema,
  updateConventionSchema,
} from '@/lib/validations/convention.validation';
import {
  approveRecommendationSchema,
  contradictionsQuerySchema,
} from '@/lib/validations/recommendation.validation';

/** The exact length of the recommendation whose approve returned 400. */
const REAL_WORLD_BODY = 'x'.repeat(642);

/**
 * Every path that gates a learning body, each with the rest of its required
 * fields filled in. A shared fixture would fail for reasons unrelated to
 * length, which is how a control arm stops meaning anything.
 */
const SUBJECTS = [
  {
    name: 'approve recommendation',
    schema: approveRecommendationSchema,
    withBody: (body: string) => ({ body, scopeLevel: 'WORKSPACE' as const }),
  },
  {
    name: 'contradiction preview',
    schema: contradictionsQuerySchema,
    withBody: (body: string) => ({ body }),
  },
  {
    name: 'create convention',
    schema: createConventionSchema,
    withBody: (body: string) => ({ body, category: 'CODING' as const }),
  },
  {
    name: 'update convention',
    schema: updateConventionSchema,
    withBody: (body: string) => ({ body }),
  },
];

describe('learning-body ceiling', () => {
  describe.each(SUBJECTS)('$name', ({ schema, withBody }) => {
    it('accepts the 642-char body that used to 400', () => {
      expect(schema.safeParse(withBody(REAL_WORLD_BODY)).success).toBe(true);
    });

    it('accepts a body at exactly the ceiling', () => {
      const atCeiling = 'x'.repeat(MAX_LEARNING_BODY_CHARS);
      expect(schema.safeParse(withBody(atCeiling)).success).toBe(true);
    });

    // The control. A schema that accepted everything would pass the arms above.
    it('still rejects a body past the ceiling', () => {
      const overCeiling = 'x'.repeat(MAX_LEARNING_BODY_CHARS + 1);
      expect(schema.safeParse(withBody(overCeiling)).success).toBe(false);
    });
  });

  it.each([
    ['approve recommendation', approveRecommendationSchema],
    ['create convention', createConventionSchema],
  ] as const)(
    '%s still rejects a fragment below the floor',
    (_name, schema) => {
      const tooShort = 'x'.repeat(MIN_LEARNING_BODY_CHARS - 1);
      const parsed = schema.safeParse({
        body: tooShort,
        category: 'CODING',
      });
      expect(parsed.success).toBe(false);
    }
  );

  describe('always-on rule body (intentionally NOT on this ceiling)', () => {
    it('stays capped at 300 for prompt budget', () => {
      const base = { visibility: 'personal' as const };
      expect(
        createAlwaysOnRuleSchema.safeParse({ ...base, body: 'x'.repeat(300) })
          .success
      ).toBe(true);
      expect(
        createAlwaysOnRuleSchema.safeParse({ ...base, body: 'x'.repeat(301) })
          .success
      ).toBe(false);
    });
  });
});
