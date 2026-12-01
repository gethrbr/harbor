import { ContextScopeLevel } from '@prisma/client';

import { createAlwaysOnRuleSchema } from '@/lib/validations/always-on.validation';
import { createConventionSchema } from '@/lib/validations/convention.validation';
import { createFactSchema } from '@/lib/validations/fact.validation';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

const CUID = 'ckxxxxxxxxxxxxxxxxxxxxxxx';

const SUBJECTS = [
  {
    name: 'convention',
    schema: createConventionSchema,
    base: { body: 'x'.repeat(20), category: 'CODING' as const },
  },
  {
    name: STORED_FACT_ATOM_TYPE,
    schema: createFactSchema,
    base: {
      name: 'A memory',
      description: 'A description',
      content: 'c'.repeat(20),
      category: 'CODING' as const,
      type: 'REFERENCE' as const,
    },
  },
  {
    name: 'always-on rule',
    schema: createAlwaysOnRuleSchema,
    base: { body: 'x'.repeat(20) },
  },
] as const;

describe('scopeLevel validators are derived from Prisma, not hand-copied', () => {
  describe.each(SUBJECTS)('$name', ({ schema, base }) => {
    it('REJECTS a level Prisma does not declare (=> 400, not a query-engine 500)', () => {
      const result = schema.safeParse({
        ...base,
        scopeLevel: 'FOLDER',
        spaceId: CUID,
      });

      expect(result.success).toBe(false);
    });

    // The control. If this ever fails, arm 1 above proves nothing.
    it('still ACCEPTS PROJECT scope', () => {
      const result = schema.safeParse({
        ...base,
        scopeLevel: 'PROJECT',
        spaceId: CUID,
      });

      expect(result.success).toBe(true);
    });

    it('accepts every level Prisma actually declares', () => {
      for (const level of Object.values(ContextScopeLevel)) {
        const result = schema.safeParse({
          ...base,
          scopeLevel: level,
          // PROJECT is the only person with a required target today; sending
          // the id unconditionally keeps this arm about the ENUM, not about
          // the per-level refinements the other tests cover.
          spaceId: CUID,
        });

        expect([level, result.success]).toEqual([level, true]);
      }
    });
  });

  it('Prisma declares exactly WORKSPACE and PROJECT, the premise of this suite', () => {
    expect(Object.values(ContextScopeLevel)).toEqual(['WORKSPACE', 'PROJECT']);
  });
});
