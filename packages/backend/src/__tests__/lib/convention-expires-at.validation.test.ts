/**
 * The rule drawer sets or clears a rule's end date
 * through `updateConventionSchema`. The service passes the field straight to
 * the row, where the daily expiry sweep reads it, so the schema is the only
 * place a bad date can be stopped.
 */
import { updateConventionSchema } from '@/lib/validations/convention.validation';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('updateConventionSchema: expiresAt', () => {
  it('takes a future day as a Date', () => {
    const next = new Date(Date.now() + 3 * DAY_MS).toISOString();
    const parsed = updateConventionSchema.safeParse({ expiresAt: next });

    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.expiresAt).toEqual(new Date(next));
  });

  it('takes null, which clears the date', () => {
    const parsed = updateConventionSchema.safeParse({ expiresAt: null });

    expect(parsed.success && parsed.data.expiresAt).toBeNull();
  });

  it('leaves the field out when the patch does not name it', () => {
    const parsed = updateConventionSchema.safeParse({ body: 'Use pnpm here.' });

    expect(parsed.success && 'expiresAt' in parsed.data).toBe(false);
  });

  // The falsifier: a day already gone would retire the rule at the next sweep.
  it('refuses a date already in the past, and one that is not a date', () => {
    const past = new Date(Date.now() - DAY_MS).toISOString();

    expect(updateConventionSchema.safeParse({ expiresAt: past }).success).toBe(
      false
    );
    expect(
      updateConventionSchema.safeParse({ expiresAt: 'next week' }).success
    ).toBe(false);
  });
});
