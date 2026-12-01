import { z } from 'zod';

export const updateUserSchema = z.object({
  name: z
    .string({ error: 'Name is required' })
    .min(3, 'Please enter your name')
    .optional(),
  /**
   * `email` is deliberately absent: the address is not edited here. Zod strips
   * unknown keys, so a client that sends `email` is not rejected; the value is
   * dropped.
   */
  preferences: z
    .record(z.string(), z.any(), { error: 'Invalid preferences format' })
    .optional(),
});
